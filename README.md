# pi-ustc-subscription

把中国科大「词元计划 / 词元工坊 TokenWorks」封装为 Pi 的订阅 provider。详细实现与设计见 [DESIGN.md](./DESIGN.md)。

## 功能

- `/login` 中选择 **中国科大词元计划**：
  - **使用科大统一身份认证登录**：OAuth + PKCE（浏览器本机回调或设备码），登录后自动获取模型网关凭据与账号可用模型；
  - **API Key 回退**：手动填写模型平台 `sk-...`，或设置 `USTC_API_KEY` / `USTC_LLM_API_KEY`。
- 自动同步模型列表：基础日常模型优先；`smart/*` 自动路由与已下架 `k3` 不进入列表。
- **模型白名单（默认全部关闭）**：只有用户通过 `/ustc-models` 手动开启的模型才会出现在 `/model` 并允许调用；未开启模型即使来自旧会话/默认配置也会在请求前被拒绝。配置保存在 `~/.pi/agent/ustc-models.json`。
- 模型成本按**第一方 API 国际站美元价目**（USD / 百万 Token）估算；未维护模型按平台额度倍率折算。
- 额度只按**用量百分比**显示：页脚常驻 `92%/3h | 96%/12h | 94%/24h`；`/ustc-quota` 显示与 pi-usage `/usage` 类似的进度条面板。

> 口径说明：
> - 平台额度是自定义代币，不代表真实人民币，也不等于 token 数；界面只显示百分比。
> - `3h`/`12h` 为滚动窗口，上游 `reset_at` 不反映实际恢复时刻，因此本扩展**不显示重置时间**。
> - 各窗口约束同一份消费，可用额度取各窗口剩余比例最小值，不可相加。

## 安装与使用

在仓库根目录执行：

```bash
pi -e .          # 仅本次启动加载
pi install .     # 安装到 ~/.pi/agent/settings.json
```

启动 Pi 后：

1. `/login` → 选择 **使用科大统一身份认证登录**（推荐），或 **Sign in with an API key** 粘贴 `sk-...`。
2. `/ustc-models` → 用 `Space` 勾选要启用的模型，`Enter` 保存（默认全部关闭）。
3. `/model` → 选择已开启的模型，如 `ustc/deepseek-flash`、`ustc/qwen-flash`。
4. 查看额度：页脚状态，或运行 `/ustc-quota`（`r` 刷新，`Esc`/`q` 关闭）。

### 模型开关配置

`/ustc-models` 也支持非交互参数：

```bash
/ustc-models list                    # 查看模型及开启状态
/ustc-models enable deepseek-flash   # 开启模型（可写多个，支持 ustc/<id>）
/ustc-models disable deepseek-flash  # 关闭模型
/ustc-models reset                   # 全部关闭
```

配置文件 `~/.pi/agent/ustc-models.json`（或 `$PI_CODING_AGENT_DIR/ustc-models.json`）：

```json
{
  "enabledModels": ["deepseek-flash", "qwen-flash"]
}
```

文件不存在、为空或格式错误时按全部关闭处理（失败关闭）。

> Pi 1.10.0 的 `pi auth` 子命令不加载扩展 provider，请使用交互式 `/login`。

## 模型与价格

基础列表（第一方国际站官方美元价，核对日期 2026-12-18，单位 USD/百万 Token）：

| 科大模型 | 对应第一方模型 | 输入 | 输出 | 缓存读 | 缓存写 |
| --- | --- | ---: | ---: | ---: | ---: |
| `deepseek-flash`（及 `-1/-2/-3`） | DeepSeek V4.1 Flash | 0.30 | 1.20 | 0.006 | 0 |
| `deepseek-v4-pro` | DeepSeek V4 Pro | 1.32 | 3.96 | 0.044 | 0 |
| `glm-5.3-flash` | GLM-5.3-Flash | 0.15 | 0.50 | 0.03 | 0 |
| `qwen-flash` | Qwen4-35B-A3B | 0.06 | 0.36 | 0.003 | 0.075 |
| `qwen-chat` / `qwen-reasoner` | Qwen3.8-27B | 0.50 | 3.00 | 0.10 | 0.625 |
| `qwen3.8-flash-next`（及 `-2`） | Qwen3.8-Flash（同架构托管代理价） | 0.15 | 0.47 | 0.016 | 0.20 |

- 其余模型：平台额度系数 × deepseek-flash 美元基准估算（每 1 系数 = 输入 $0.15 / 输出 $0.60 / 缓存读 $0.03 / 缓存写 $0.15）。
- 可在 `~/.pi/agent/models.json` 用 `modelOverrides["ustc/<id>"].cost` 覆盖单个模型成本。
- 模型元数据快照可用 `npm run update-catalog` 更新。

## 额度显示

- 页脚：`92%/3h | 96%/12h | 94%/24h`（样式读取 `~/.pi/agent/usage.json` 的 pi-usage display 配置）。
- `/ustc-quota`：主面板内联显示（非弹窗浮层），每个窗口 30 格进度条 + `X% used`，并显示 RPM/并发、当前模型参考价与更新时间。
- 统一认证模式含账户级共享 `24h` 窗口；API Key 模式只有 Key 级 `3h/12h`（上游限制，`/user/info` 对虚拟 Key 返回 403）。

## 测试与限制

```bash
npm test
```

18 项单元测试全部通过（mock OIDC IdP 浏览器/设备码流程、额度解析、百分比展示、定价与过滤、模型开关配置默认关闭与持久化）。

已知限制：
- 第一方价格不含促销/批量/错峰折扣；`qwen3.8-flash-next` 使用 Qwen3.8-Flash 托管价代理。
- 校外访问可能需要学校 iWAN/VPN。
- 额度每 60 秒刷新一次，平台快照本身可能有约 30 秒缓存。

完整架构、数据流与安全设计见 [DESIGN.md](./DESIGN.md)。
