# 设计文档：pi-ustc-subscription

把中国科大「词元计划 / 词元工坊 TokenWorks」封装为 Pi 的订阅 provider。本文档总结实现结构、数据来源、关键决策与限制。

## 1. 目标与范围

- 在 Pi 的 `/login` 中增加 provider「中国科大词元计划」，支持：
  - 科大统一身份认证 OAuth 登录（浏览器回调 / 设备码），自动换取模型网关凭据与该账号模型目录；
  - 手动填写模型平台 API Key（回退方案），或环境变量 `USTC_API_KEY` / `USTC_LLM_API_KEY`。
- 自动获取模型列表并过滤：基础日常模型优先；`smart/*` 自动路由和已下架 `k3`/`kimi-k3` 不进入列表；非聊天模型不进入聊天列表。
- 模型白名单默认全部关闭：用户通过 `/ustc-models` 手动开启的模型才可见并可调用；配置存于 `<agent-dir>/ustc-models.json`。
- 模型成本（Pi model cost）使用第一方 API 官方美元价目，不用中科大平台内部“价格”系数。
- 额度只按用量百分比展示（平台额度是自定义代币，不代表真实人民币）；不显示重置时间。
- 页脚常驻占比状态，`/ustc-quota` 提供与 `pi-usage /usage` 类似的用量面板。

不在范围内：代用户输入密码/MFA、绕过学校额度或权限、把平台额度换算成 token 或真实货币。

## 2. 模块结构

```text
src/
  index.ts              扩展入口：registerProvider、凭据解析、quota 轮询、页脚状态、/ustc-quota
  oauth.ts              OIDC 浏览器/设备码登录、ID Token 校验、bootstrap、token refresh、usage 查询
  catalog.ts            公开模型目录解析、模型过滤/排序、Pi 模型定义构建、网关 /v1/models
  model-config.ts       用户模型开关配置（ustc-models.json）解析、原子保存与默认关闭逻辑
  first-party-prices.ts 基础模型第一方美元价目 + 未维护模型的额度倍率估算
  quota.ts              /key/info 与 /ai/api/v1/usage 解析、窗口合并、状态/面板格式化
  catalog-snapshot.ts   官方公开目录静态元数据快照（脚本生成）
scripts/update-catalog.mjs
test/
```

运行时只依赖 Pi 宿主提供的 `@earendil-works/pi-ai`、`pi-coding-agent`、`pi-tui`，没有第三方运行时依赖。

## 3. 认证与凭据

### 3.1 统一身份认证 OAuth

- 使用学校公开 OAuth 客户端 `client_id=tokenworks`（与 TokenWorks 官方客户端一致），无 client secret。
- 授权码 + PKCE S256；`state` 常量时间比较；`nonce` 绑定；学校声明支持时校验 `iss`。
- 浏览器模式：本机 `127.0.0.1` 随机端口监听 `/oauth/callback`；若浏览器无法回调，可粘贴完整回调链接。
- 设备码模式：调用 `device_authorization_endpoint`，轮询 token 接口处理 `authorization_pending` / `slow_down`。
- ID Token 用 JWKS 做 RS256 验签（RSA ≥ 2048），校验 `iss`、`aud`、`azp`、`exp`、`iat`、`nbf`、`nonce`、`at_hash`、`sub`。
- 调用 `userinfo` 并校验 `sub` 与 ID Token 一致；refresh 时 subject 必须保持不变。

### 3.2 模型网关凭据（bootstrap）

登录/刷新后请求 `GET https://id.ustc.edu.cn/ai/api/v1/bootstrap`（Bearer access token）：

- 只接受 `inferenceProvider=gateway`、static bearer、无额外自定义请求头；
- 网关地址必须为 `https://*.ustc.edu.cn`（443 端口），自动补 `/v1`；
- 返回 `inferenceGatewayApiKey`、模型目录（`inferenceModels`）和 `expiresAt` / `configRecheckIntervalMinutes`。

凭据保存在 Pi 的 `~/.pi/agent/auth.json`（`ustc` 条目）：`type=oauth`、access/refresh token、gateway key、gateway base URL、可用模型 ID 等。扩展不把凭据写入自己的文件或日志。

### 3.3 刷新策略

- 模型调用使用 gateway API Key；额度查询同时使用 gateway key（`/key/info`）和 OAuth access token（`/ai/api/v1/usage`）。
- `expires` 取 access token 过期、bootstrap 配置过期、`refreshAt + 5 分钟` 三者最早值；Pi 在到期前 5 分钟触发 refresh。
- refresh 时若 access token 仍有效（距离过期 > 60 秒），复用现有 access token 重新 bootstrap，避免频繁轮换 refresh token；否则刷新 token 并校验新 ID Token。

### 3.4 手动 API Key

- `/login` → API key → 校验网关 `/v1/models`（401/403 拒绝；422 额度耗尽等仍保存，后续刷新列表）。
- 支持环境变量 `USTC_API_KEY` / `USTC_LLM_API_KEY`（不落 `auth.json`）。

## 4. 模型目录与定价

### 4.1 模型目录

- 元数据来源：`src/catalog-snapshot.ts`（静态快照）+ 实时请求 `https://llm.ustc.edu.cn/api/models/public` + 当前凭据访问网关 `/v1/models`。
- 过滤：非聊天模式（decisions / embedding / rerank / image / ocr）与 `smart/default`、`smart/reasoning`、`k3`、`kimi-k3` 排除。
- 排序：基础列表优先（`deepseek-flash`、`qwen-flash`、`glm-5.3-flash`、`qwen-chat`、`qwen-reasoner`、`qwen3.8-flash-next`、`deepseek-v4-pro`），同系列别名随后。
- 动态目录刷新由自定义 `refreshModels` 只更新内存中的模型表，不把价格持久化到 `models-store.json`，避免旧缓存覆盖新价目。
- `/model` 仅展示当前凭据实际可调用且被用户手动开启的模型（先按 bootstrap `inferenceModels` / `/v1/models` / `availableModelIds` 过滤，再按 `enabledModels` 过滤）。
- 模型开关配置：`<agent-dir>/ustc-models.json` 的 `enabledModels` 数组（接受裸 ID 或 `ustc/<id>`）；文件缺失、为空或格式无效时一律视为全部关闭。`/ustc-models` 提供 TUI 多选（Space 切换 / Enter 保存 / Esc 取消）以及 `list`、`enable <id...>`、`disable <id...>`、`reset` 文本子命令，保存时原子写入并立即刷新模型可用性。
- 失败关闭的实际调用保护：`filterModels` 为空时隐藏全部科大模型；同时 provider 的 `stream` / `streamSimple` 在发请求前再次检查开关，未开启的模型（包括旧会话或默认模型）直接返回错误流，不会真正请求上游。

### 4.2 定价

平台公开目录里的价格字段是自定义额度系数，不是真实货币；Pi `cost` 改用第一方国际站美元价目（USD / 百万 Token，核对日期 2026-12-18）：

| 科大模型 | 第一方对应 | 输入 | 输出 | 缓存读 | 缓存写 |
| --- | --- | ---: | ---: | ---: | ---: |
| `deepseek-flash` / `-1/-2/-3` | DeepSeek V4.1 Flash | 0.30 | 1.20 | 0.006 | 0 |
| `deepseek-v4-pro` | DeepSeek V4 Pro | 1.32 | 3.96 | 0.044 | 0 |
| `glm-5.3-flash` | GLM-5.3-Flash | 0.15 | 0.50 | 0.03 | 0 |
| `qwen-flash` | Qwen4-35B-A3B | 0.06 | 0.36 | 0.003 | 0.075 |
| `qwen-chat` / `qwen-reasoner` | Qwen3.8-27B | 0.50 | 3.00 | 0.10 | 0.625 |
| `qwen3.8-flash-next` / `-2` | Qwen3.8-Flash（同架构托管代理价） | 0.15 | 0.47 | 0.016 | 0.20 |

- DeepSeek 取峰时 list price（错峰半价）；Qwen 取 Alibaba Model Studio 国际站（Singapore）美元价。
- `qwen3.8-flash-next` 为开放权重模型，官方无独立第一方 API 标价，按同架构的 Qwen3.8-Flash 价目代理。
- 其余未维护模型：平台额度系数 × 统一美元基准（以 `deepseek-flash` 为锚：每 1 额度系数 = 输入 $0.15 / 输出 $0.60 / 缓存读 $0.03 / 缓存写 $0.15），标注为估算价；无系数按 0。
- 用户可在 `~/.pi/agent/models.json` 的 `modelOverrides["ustc/<id>"].cost` 覆盖单个模型成本。

## 5. 额度查询与展示

### 5.1 接口

| 模式 | 接口 | 返回 |
| --- | --- | --- |
| API Key / gateway key | `GET https://api.llm.ustc.edu.cn/key/info` | Key 级窗口：`budget_limits[]` + `budget_limits_usage[duration].current_spend` |
| 统一认证 | `GET https://id.ustc.edu.cn/ai/api/v1/usage` | Key 级 `budget_windows[]` + 账户级共享 `account`（24h） |

解析规则：
- 接收数字或数字字符串金额；缺失/非法值视为未知，不当作 0。
- 跳过 `limit_status=unlimited`、非 `ok` 窗口、非 `fresh` 快照；整体不可用时返回空并在界面提示。
- 合并时 Key 级窗口优先取实时 `/key/info`，`usage` 补充 Key 级缺口与账户级 `24h` 窗口。
- `reset_at` / `resets_in_seconds` 会解析保留，但**不用于展示**。

### 5.2 窗口行为（实测）

- `3h` / `12h` 是滚动窗口（OMP 历史 422 日志可见 Spend 下降、提前恢复、恢复后又立即撞墙）；上游 `reset_at` 当前常为整点，不反映实际恢复时刻。因此界面不显示重置时间。
- `24h` 为账户级共享窗口，实测每日 00:00 重置；API Key 看不到（虚拟 Key 调用 `/user/info` 返回 403），完整 24h 需统一认证 usage。
- 各窗口约束同一份消费，可用额度取各窗口剩余比例最小值，不能相加。

### 5.3 页脚状态

- 当当前模型 provider 为 `ustc` 时，`ctx.ui.setStatus("ustc.quota", ...)` 显示各窗口用量，例如 `92%/3h | 96%/12h | 94%/24h`。
- 样式读取 `~/.pi/agent/usage.json` 与 pi-usage 相同的 display 配置（format/separator/staleMarker/colors/status；`providers.ustc` 可覆盖），`{reset}` 被忽略并移除。
- 默认格式 `{percent}%/{label}`；颜色按已用比例：默认 dim / ≥80% warning / ≥90% error。
- 刷新：session_start、模型切到 USTC、`agent_settled`、每 60 秒定时 + `/ustc-quota` 强制刷新。失败时保留上次快照并标记 stale。

### 5.4 `/ustc-quota` 面板

- TUI：使用 `ctx.ui.custom` 在 Pi 主面板区域渲染（**非 overlay**），布局参考 pi-usage `/usage`：
  标题（`中国科大词元计划 (ustc)`）→ 方式/数据源/账号 → 每个窗口显示标签、30 格进度条、`X% used` → RPM/并发/预算作用域/当前模型与第一方参考价 → Updated 时间 → 提示/说明 → 底部 `r refresh · escape close`。
- 交互：`r` 重新拉取，`Esc`/`q` 关闭。
- 非 TUI：print 模式输出纯文本面板；RPC 模式通过通知返回单行摘要。

## 6. 安全与隐私

- 不接触/记录用户密码、通行密钥、MFA；认证全在学校官方页面完成。
- 仅信任 `*.ustc.edu.cn` HTTPS 端点（bootstrap 网关、OIDC/JWKS/userinfo）。
- 回调服务器只监听 `127.0.0.1`，校验 Host/path/state/iss；重复/失败回调不消耗登录。
- 不把 access/refresh token、gateway key 写入日志、状态文本或模型目录；展示账号只显示用户显示名/别名。
- 仓库和文档不包含真实 API Key、学号别名或个人邮箱（示例使用 `demo_user`、`demo_alias`、`test@example.com`）。

## 7. 错误处理与已知限制

- OAuth/额度接口错误在页面/命令内提示，不崩溃；stale 快照保留上一次有效数据。
- 上游 422 `budget_exceeded` 是预算耗尽（不是 RPM 429）；切换模型不能绕过，按普通请求错误展示，不自动重置。
- `pi auth` CLI 子命令（Pi 1.10.0）不加载扩展 provider，需交互式使用 `/login`。
- API Key 模式缺少账户级 24h；同一账户多把 Key 共享 24h 但 `/key/info` 无法推导总量。
- 平台接口/模型目录可能变动；元数据快照可用 `npm run update-catalog` 更新；模型列表动态刷新。
- 校外网络可能需 iWAN/VPN 才能访问科大认证/模型域名。
- 额度轮询默认 60 秒，平台快照本身可能有约 30 秒缓存。
- 模型开关默认全部关闭；升级后首次启动需运行 `/ustc-models` 手动开启模型，否则 `/model` 不会列出任何科大模型。

## 8. 测试

`npm test`（`node --test`，18 项）覆盖：
- 浏览器 OAuth（mock IdP：PKCE、回调校验、ID Token 验签、bootstrap、refresh 轮换）；
- 设备码 OAuth（`authorization_pending` → token）；
- bootstrap 解析与信任边界；
- `/key/info`、`/ai/api/v1/usage` 解析、stale/unlimited 处理、窗口合并、`resets_in_seconds` 兜底；
- 仅百分比展示、无货币/token 折算、页脚样式与阈值颜色；
- 目录只取元数据、平台价格被忽略、基础列表第一方价目、未维护模型倍率估算、`smart/*`/`k3` 过滤与排序；
- 模型开关配置默认全部关闭（缺失/损坏/空配置）、ID 规范化与去重、排序原子保存及按开启集合过滤。
