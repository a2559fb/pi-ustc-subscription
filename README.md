# pi-ustc-subscription

把中国科大「词元计划 / 词元工坊 TokenWorks」封装成 Pi 的**订阅 provider**：

- `/login` 里直接出现 **中国科大词元计划**：
  - **使用科大统一身份认证登录**（OAuth 2.0 授权码 + PKCE，本机 `127.0.0.1` 自动回调；远程/无浏览器支持设备码）；
  - 登录后自动调用学校 `/ai/api/v1/bootstrap`，取得模型网关地址、网关 API Key 和该账号可用的模型目录；
  - 也支持 **手动填写模型平台 API Key**（回退方案，`sk-...`）。
- **自动获取模型列表**：合并学校公开模型目录的元数据（模型 ID、显示名、上下文）与网关 `/v1/models`
  （当前凭据实际可调用的模型）；`smart/*` 自动路由和已下架的 Kimi K3 不放入列表，基础模型排在前面。
- **模型价格**：基础列表使用厂商**国际站官方美元价目**（USD / 百万 Token）；
  其余模型不逐个维护，按平台额度倍率（自定义代币系数）× 统一美元基准折算（近似值），写入 Pi 的 model cost。
- **额度按百分比显示**：中科大返回的额度是平台自定义代币，不代表真实人民币。
  页脚和 `/ustc-quota` 只显示 `已用% / 剩余%`、重置时间与倒计时，不显示 `¥` 金额、也不做 token 折算。

> 重要口径：
> - 平台额度是**自定义代币**（宣传的“每天 1 亿 token”对应平台日预算 100 单位），不是人民币，也不是剩余 token 数。
> - Pi 的成本估算按**第一方 API 国际站美元价目**（USD / 百万 Token）；Pi 自带 UI 的 `$` 标签与之匹配。
> - 未维护的模型用“平台额度倍率 × 标准美元基准（以 deepseek-flash 为锚）”估算，属近似值，可在 `models.json` 覆盖。
> - 各预算窗口约束同一份消费，可用额度取各窗口剩余百分比的最小值，不能相加。

## 安装

本地包（在本仓库目录内执行；推荐先用 `-e` 试一次）：

```bash
# 仅当前启动加载
pi -e .

# 安装到用户配置（会写入 ~/.pi/agent/settings.json 的 packages）
pi install .
```

如果在上一级目录（包含 `pi-ustc-subscription/` 的目录）执行，对应命令为
`pi -e ./pi-ustc-subscription` / `pi install ./pi-ustc-subscription`。

重启 Pi 后：

```text
/login
```

选择 **使用科大统一身份认证登录**（浏览器或设备码）即可；或选择 **Sign in with an API key**，
粘贴在模型平台控制台申请的 API Key。

然后选择模型：

```text
/model   →   ustc/deepseek-flash   等
```

也可以在会话中切换：

```text
/model ustc/deepseek-flash
```

> 说明：Pi 1.10.0 的 `pi auth login/check` 子命令在加载 `ModelRuntime` 时不会加载扩展 provider，
> 所以在本扩展里请使用交互式 `/login` / `/logout`（已在 Pi 1.10.0 实测扩展加载、模型调用和额度面板）。
> 如果你之前在 `~/.pi/agent/models.json` 里手写过 `providers.USTC`，可以保留作为回退，或在确认新
> provider 正常后删除，避免 `/model` 里出现两个科大 provider。

## 使用

### 统一身份认证登录

`/login` 里选「使用科大统一身份认证登录」，然后：

1. **浏览器登录（推荐）**：Pi 显示授权链接，完成学校统一身份认证（密码/通行密钥/MFA 都在学校页面）；
   本机 `127.0.0.1` 随机端口回调自动完成。若浏览器与 Pi 不在同一台机器或回调未完成，把浏览器地址栏
   的完整回调链接（`http://127.0.0.1:<port>/oauth/callback?...`）粘贴回 Pi。
2. **设备码登录（远程/无浏览器）**：显示 `https://id.ustc.edu.cn/oidc/device?user_code=...` 和用户码；
   在任意浏览器打开链接完成登录，Pi 自动轮询 token 接口。

登录成功后会显示「已连接中国科大词元计划」，凭据（OAuth access/refresh token、网关 API Key、模型列表）
由 Pi 保存在 `~/.pi/agent/auth.json` 的 `ustc` 条目中（权限由 Pi 管理，扩展不写密码）。
Access token 过期前 Pi 会自动刷新；刷新时复用有效 access token 重新 bootstrap 网关配置，避免频繁轮换 refresh token。

### 手动 API Key（回退）

`/login` → **Sign in with an API key** → 选择 **中国科大模型平台 API Key** → 粘贴 `sk-...`。
也可以直接设置环境变量（不需要保存到 `auth.json`）：

```bash
export USTC_API_KEY='sk-...'          # 或 USTC_LLM_API_KEY
pi -e .
```

## 额度显示（仅百分比）

### 页脚

当当前模型 provider 是 `ustc` 时，页脚显示（key: `ustc.quota`）：

```text
92%/3h · 2h20m | 96%/12h · 2h20m | 94%/24h · 2h20m
```

样式直接复用 `~/.pi/agent/usage.json` 中与 pi-usage 相同的 display 配置（缺省时使用 pi-usage 默认值）：

- 读取 `display.format`、`display.separator`、`display.resetFormat`、`display.staleMarker`、
  `display.colors`、`display.status`；`providers.ustc.display` / `enabled` 可覆盖。
- `providers.ustc.windows` 可用 USTC 的窗口 ID（如 `["3h", "12h", "24h"]`）选择/排序；
  顶层 `windows` 是 pi-usage 的窗口 ID（`fiveHour`/`weekly` 等），不会套用到 USTC。
- 模板占位符与 pi-usage 一致：`{percent}`（已用%、四舍五入）、`{remaining}`（`100 - {percent}`）、
  `{label}`（窗口 ID）、`{reset}`（按 `resetFormat` 格式化的重置倒计时/时间）、`{stale}`。
- 颜色按**每个窗口的已用比例**分别着色，默认 `dim` / 已用 ≥80% `warning` / 已用 ≥90% `error`，
  可在 usage.json 的 `display.colors` 中调整或设为 `false`。
- `resetFormat: "compact"` 输出如 `2h20m`、`1d4h`；重置时间为北京时间（各窗口独立显示）。
- 百分比由中科大返回的预算计算：`已用% = current_spend / max_budget × 100`，
  `剩余% = 100 - round(已用%)`。
- 统一认证模式含账户共享 `24h` 窗口；API Key 模式只有 `3h/12h`（见下文）。
- 最近一次刷新失败时保留上一次数据并追加 `staleMarker`（默认 `(stale)`）。

### `/ustc-quota`

```text
中国科大词元计划 · 额度
方式: 统一身份认证 · 数据源: usage + /key/info · 账号: demo_user · RPM: 20 · 并发: 20
快照更新: 2026-12-18 21:39:30（北京时间） · 预算作用域: user

窗口  范围      已用%  剩余%  重置时间(北京)  倒计时
3h    Key      8.3%   91.7%  12-19 00:00     2h 20m
12h   Key      4.4%   95.6%  12-19 00:00     2h 20m
24h   用户共享  5.5%   94.5%  12-19 00:00     2h 20m

当前模型 deepseek-flash 第一方参考价（USD/百万 Token）：输入 $0.3 · 输出 $1.2 · 缓存读 $0.006 · 缓存写 $0

说明: 平台额度是自定义代币（不代表真实人民币），此处仅按百分比显示；模型成本按第一方 API 公开价（USD/百万 Token）估算，与平台额度无关。各窗口约束同一份消费，可用额度取最小剩余。
```

- `r` 刷新，`Esc`/`q` 关闭（TUI overlay）；非 TUI 模式输出纯文本 / RPC 通知摘要。
- 每 60 秒后台刷新一次；完成一轮对话（`agent_settled`）和切换模型时也会刷新。
- 不显示平台额度原始数字或 `¥`；也不按模型价格把额度换算成 token（两者计价体系不同，无法可靠折算）。

### 重置时间与滚动窗口

页脚和 `/ustc-quota` 中的重置时间/倒计时直接来自上游返回的 `reset_at`（以及 `/ai/api/v1/usage` 的
`resets_in_seconds` 兜底），本扩展不在本地按 3h/12h 推算边界，也不硬编码整点窗口。

**重要修正（根据本机 OMP 历史 session 中的 422 日志核实）**：`3h` 和 `12h` 实际是**滚动/滑动窗口**，
不是整点固定重置；`reset_at` 字段目前实测常返回 00:00/12:00 整点，但不能当作滚动窗口的实际解封时刻。
日志证据：
- 2026-11-12 22:38 `3h` 报错 Spend=$30.0874，22:47 Spend 降到 $30.0024 仍报错，22:55 请求成功（远早于 00:00）；
- 2026-11-25 13:40 `3h` 报错 Spend=$30.0798，13:46 成功，13:47 Spend=$30.0637 又报错，15:02 再成功；
  固定 3h 边界窗口不可能在 13:46 短暂解封又立刻撞墙；
- 12h 报错期间 Spend 也会下降（如 $71.1895 → $70.3877、$70.6889 → $70.1752）；
- `24h` 账户窗口则保持每日 00:00 固定重置（傍晚到 23:50 Spend 不变，次日 00:00 后才恢复）。

因此本扩展当前显示的 `reset_at` / 倒计时只是上游字段，不应理解为“到这个时间一定恢复”；若需精确判断
是否可继续调用，应以实际请求结果为准。

### 为什么 API Key 模式没有 24h？

`/key/info` 的虚拟 Key 限制 `allowed_routes: ["llm_api_routes", "/key/info"]`，调用 `/user/info` 返回
**403**；账户级 24h 共享预算不暴露给虚拟 Key。`/key/info` 只返回 Key 级 `budget_limits`（通常 `3h=30`、
`12h=70`、`reset_at`）。要看到 24h（`max_budget=100`、当前实测 `reset_at` 为每日 00:00）以及同一账户多把 Key 的总用量，
请使用统一身份认证登录（`/ai/api/v1/usage` 的 `account` 字段）。本扩展不会用本地 token 统计冒充学校余额，
也不在缺少基线时猜测 24h。

## 模型列表与定价策略

- **基础列表优先**（日常使用 + 常见选择，精确维护第一方国际站官方美元价目）：
  `deepseek-flash`（及 `-1/-2/-3` 同系列别名）、`qwen-flash`、`glm-5.3-flash`、`qwen-chat`、
  `qwen-reasoner`、`qwen3.8-flash-next`（及 `-2`）、`deepseek-v4-pro`（若账号可用）。
- **不放入列表**：`smart/default`、`smart/reasoning`（平台自动路由别名），以及已下架的
  `k3`/`kimi-k3`。其它非聊天模型（decision / embedding / rerank / image / OCR）也不进入聊天模型列表。
- **其余模型**：按中科大公开目录里的平台额度系数（输入/输出/缓存读/缓存写）乘以统一美元基准折算，
  标记为估算价（`estimated`）；不逐个维护第一方价目。

模型列表元数据来自：静态快照 `src/catalog-snapshot.ts`（`npm run update-catalog` 从
`https://llm.ustc.edu.cn/api/models/public` 生成）+ 启动/登录时实时请求公开目录与网关 `/v1/models`。
动态目录只更新内存，不持久化价格，避免旧缓存覆盖新价目。

### 基础列表：第一方国际站官方价（USD / 百万 Token，核对日期 2026-12-18）

| 科大模型 ID | 第一方对应模型 | 输入 | 输出 | 缓存读 | 缓存写 | 来源 |
| --- | --- | --- | --- | --- | --- | --- |
| `deepseek-flash` / `-1/-2/-3` | DeepSeek V4.1 Flash | $0.30 | $1.20 | $0.006 | $0 | DeepSeek 官方 list price（峰时；错峰半价） |
| `deepseek-v4-pro` | DeepSeek V4 Pro | $1.32 | $3.96 | $0.044 | $0 | DeepSeek 官方 list price（峰时） |
| `glm-5.3-flash` | GLM-5.3-Flash | $0.15 | $0.50 | $0.03 | $0 | Z.ai 官方国际站 |
| `qwen-flash` | Qwen4-35B-A3B | $0.06 | $0.36 | $0.003 | $0.075 | Alibaba Cloud Model Studio 国际站（Singapore） |
| `qwen-chat` / `qwen-reasoner` | Qwen3.8-27B | $0.50 | $3.00 | $0.10 | $0.625 | Alibaba Cloud Model Studio 国际站（Singapore） |
| `qwen3.8-flash-next` / `-2` | Qwen3.8-Flash（托管同架构代理价） | $0.15 | $0.47 | $0.016 | $0.20 | Alibaba Cloud Model Studio 国际站（Singapore） |

### 其余模型：额度倍率估算

以 `deepseek-flash` 为基准锚点：

- 平台额度系数：输入 `2.0`、输出 `2.0`、缓存读 `0.2`
- 第一方美元价：输入 `$0.30`、输出 `$1.20`、缓存读 `$0.006`

因此每 1 平台额度系数折算为：输入 `$0.15`、输出 `$0.60`、缓存读 `$0.03`、缓存写 `$0.15`。
未维护的模型按 `平台系数 × 上述基准` 得到近似成本，并在 `/ustc-quota` 中标注「按额度倍率估算」。
如果平台目录没有该模型的额度系数，则成本按 0 计。

说明/限制：
- Qwen3.8 Flash Next 为开放权重模型，官方未单独列出第一方 API 标价；这里按同架构的官方托管
  Qwen3.8-Flash 国际站价目作代理（代码和文档均有标注）。
- DeepSeek 官方错峰价格为 list price 的 50%；本扩展取常规峰时 list price，不随北京时间切换。
- `smart/*` 自动路由与 `k3`/`kimi-k3` 已从模型列表排除。
- 官方调价后可修改 `src/first-party-prices.ts`；也可以单个覆盖（写入 `~/.pi/agent/models.json`，
  覆盖优先于扩展定义，`cost` 四个字段需完整）：
  ```json
  {
    "modelOverrides": {
      "ustc/deepseek-flash": { "cost": { "input": 0.3, "output": 1.2, "cacheRead": 0.006, "cacheWrite": 0 } }
    }
  }
  ```
- 模型请求使用网关的 OpenAI 兼容 Chat Completions 接口（`https://api.llm.ustc.edu.cn/v1/chat/completions`），
  已实测支持工具调用、流式 reasoning、`reasoning_effort` 与 usage 计费。
- 首次登录/刷新后 `/model` 只列出该账号实际可调用的模型（来自 bootstrap `inferenceModels` / `/v1/models`）。

## 架构与文件

```text
src/
  index.ts             扩展入口：registerProvider、quota 轮询、页脚状态、/ustc-quota 命令
  oauth.ts             OIDC 登录（浏览器回调 + 设备码）、ID Token 校验、bootstrap、refresh
  catalog.ts           模型目录元数据解析、基础列表排序/过滤、Pi 模型定义构建、网关 /v1/models
  first-party-prices.ts 基础模型第一方美元价目 + 其余模型额度倍率估算
  quota.ts             /key/info 与 /ai/api/v1/usage 解析、窗口合并、百分比格式化
  catalog-snapshot.ts  学校模型目录静态元数据快照（自动生成，不含平台价格）
scripts/update-catalog.mjs
test/                  node --test 单元测试（mock OIDC IdP + quota 解析 + 第一方定价）
```

### 安全相关

- 只使用学校公开 OAuth 客户端 `client_id=tokenworks`（与 TokenWorks 官方客户端一致），无 client secret。
- PKCE S256 + state（常量时间比较）+ nonce + `iss` 校验（学校声明支持 `authorization_response_iss_parameter_supported`）。
- ID Token 用 JWKS 做 RS256 验签（RSA ≥ 2048），校验 iss/aud/azp/exp/iat/nbf/nonce/at_hash/sub；
  userinfo 的 sub 必须与 ID Token 一致；refresh 后 subject 必须保持不变。
- bootstrap 响应只接受 `https://*.ustc.edu.cn`（端口 443）上的 static bearer 网关，拒绝额外自定义头和其它域名。
- 不记录 access token / refresh token / API Key 到日志；状态只显示额度和脱敏后的账号显示名/别名。

## 测试

```bash
# 在仓库根目录执行
npm test
```

当前 12 项测试通过，覆盖：
- 浏览器 OAuth 全流程（本地 mock IdP：PKCE、回调校验、ID Token 验签、bootstrap、refresh 轮换）
- 设备码 OAuth 流程（`authorization_pending` → token）
- bootstrap 解析与信任边界
- `/key/info`、`/ai/api/v1/usage` 解析，stale/unlimited 处理，窗口合并
- 额度仅按百分比显示（断言无 `¥`/`$`/`tokens` 折算）、严重度阈值
- 学校目录只取元数据、平台价格被忽略、基础列表第一方价目、未维护模型倍率估算、`smart/*`/`k3` 过滤与排序

## 已知限制

- `pi auth` 子命令不加载扩展 provider（Pi 1.10.0 架构限制），请交互式使用 `/login`。
- 仅统一认证模式能读取账户级共享 24h 窗口；API Key 模式只能看到 Key 级 `3h/12h`（上游路由限制）。
- 同一账户多把 API Key 共享 24h 额度，但 `/key/info` 的 `spend` 只是单 Key 累计值，无法推导账户总量。
- 第一方价格取公开国际站标价，不含促销/批量/错峰折扣；未维护模型按额度倍率近似估算。
- `smart/*` 自动路由与已下架 `k3` 不在模型列表；`qwen3.8-flash-next` 用 Qwen3.8-Flash 官方托管价作代理。
- 官方模型目录/网关模型列表可能随学校调整；元数据快照可 `npm run update-catalog` 更新。
- 校外网络可能需按学校规定连接 iWAN/VPN 才能访问 `id.ustc.edu.cn` 与 `api.llm.ustc.edu.cn`。
- 额度轮询默认 60 秒，平台用量快照本身可能有约 30 秒缓存；关键时刻用 `/ustc-quota` 强制刷新。
