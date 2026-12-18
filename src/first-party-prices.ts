/**
 * 模型成本估算价目（USD / 百万 Token）。
 *
 * 背景：
 *   - 中科大词元计划的“额度”是自定义代币，不代表真实人民币；额度只按百分比展示。
 *   - Pi 的成本估算改用模型厂商第一方 API 的公开美元标价，便于和其他 provider 横向比较。
 *
 * 维护策略：
 *   1) 基础列表（日常使用 + 常见选择）使用第一方国际站官方美元价目（核对日期 2026-12-18）；
 *   2) 其余模型不逐个维护，用科大公开目录里的“额度倍率”（平台计费系数）按统一美元基准折算；
 *   3) `smart/*` 自动路由、已下架的 Kimi K3 等不放入模型列表。
 *
 * 覆盖：如需精确到某个模型，可在 ~/.pi/agent/models.json 的
 * modelOverrides["ustc/<id>"].cost 中覆盖（优先级高于扩展）。
 */
export interface FirstPartyPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 对应的第一方模型/来源说明。 */
  reference: string;
  /** 官方价目页（估算项为空）。 */
  source: string;
  /** 是否为按额度倍率估算的近似价。 */
  estimated?: boolean;
  note?: string;
}

export const FIRST_PARTY_PRICES_CHECKED_AT = "2026-12-18";

// ---------------------------------------------------------------------------
// 基础列表：第一方国际站官方美元价目
// ---------------------------------------------------------------------------

const DEEPSEEK_FLASH: FirstPartyPrice = {
  input: 0.3,
  output: 1.2,
  cacheRead: 0.006,
  cacheWrite: 0,
  reference: "DeepSeek V4.1 Flash",
  source: "https://api-docs.deepseek.com/quick_start/pricing",
  note: "官方 list price（峰时）；错峰为半价",
};

const DEEPSEEK_V4_PRO: FirstPartyPrice = {
  input: 1.32,
  output: 3.96,
  cacheRead: 0.044,
  cacheWrite: 0,
  reference: "DeepSeek V4 Pro",
  source: "https://api-docs.deepseek.com/quick_start/pricing",
  note: "官方 list price（峰时）；错峰为半价",
};

const GLM_5_3_FLASH: FirstPartyPrice = {
  input: 0.15,
  output: 0.5,
  cacheRead: 0.03,
  cacheWrite: 0,
  reference: "GLM-5.3-Flash",
  source: "https://docs.z.ai/guides/overview/pricing",
};

// Alibaba Cloud Model Studio 国际站（Singapore）官方美元价目。
const QWEN4_35B_A3B: FirstPartyPrice = {
  input: 0.06,
  output: 0.36,
  cacheRead: 0.003,
  cacheWrite: 0.075,
  reference: "Qwen4-35B-A3B",
  source: "https://www.alibabacloud.com/help/en/model-studio/qwen4-35b-a3b",
  note: "国际站（Singapore）价目；缓存写按 5 分钟显式缓存创建价",
};

const QWEN3_8_27B: FirstPartyPrice = {
  input: 0.5,
  output: 3,
  cacheRead: 0.1,
  cacheWrite: 0.625,
  reference: "Qwen3.8-27B",
  source: "https://www.alibabacloud.com/help/en/model-studio/qwen3-8-27b",
  note: "国际站（Singapore）价目；缓存读按 Input (cache hit)",
};

const QWEN3_8_FLASH: FirstPartyPrice = {
  input: 0.15,
  output: 0.47,
  cacheRead: 0.016,
  cacheWrite: 0.2,
  reference: "Qwen3.8-Flash（代理 Flash-Next）",
  source: "https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash",
  note: "国际站（Singapore）价目；Qwen3.8-Flash-Next 为开放权重模型，无独立第一方 API 标价，按同架构的官方托管 Qwen3.8-Flash 计",
};

// ---------------------------------------------------------------------------
// 其余模型：按平台额度倍率 × 标准美元基准折算
// ---------------------------------------------------------------------------
//
// 以基础列表中的 deepseek-flash 为锚点：
//   平台额度系数：输入 2.0、输出 2.0、缓存读 0.2
//   第一方美元价：输入 $0.30、输出 $1.20、缓存读 $0.006 / 百万 Token
// 得到“每 1 平台额度系数”的估算美元基准。
// 该估算只用于未维护的模型，避免把全部模型硬编码；精确价请覆盖 models.json。
const USD_PER_QUOTA_INPUT = DEEPSEEK_FLASH.input / 2.0; // 0.15
const USD_PER_QUOTA_OUTPUT = DEEPSEEK_FLASH.output / 2.0; // 0.60
const USD_PER_QUOTA_CACHE_READ = DEEPSEEK_FLASH.cacheRead / 0.2; // 0.03
const USD_PER_QUOTA_CACHE_WRITE = USD_PER_QUOTA_INPUT; // 0.15

export interface QuotaCoefficients {
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
}

const ZERO: FirstPartyPrice = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reference: "未匹配第一方价（按 0 计）",
  source: "",
};

function nonnegative(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 按平台额度倍率折算的近似美元价（仅用于未维护的模型）。 */
export function estimatePriceFromQuota(quota: QuotaCoefficients | undefined): FirstPartyPrice {
  if (!quota) return ZERO;
  const inputCoef = nonnegative(quota.input);
  const outputCoef = nonnegative(quota.output);
  const cacheReadCoef = nonnegative(quota.cacheRead);
  const cacheWriteCoef = nonnegative(quota.cacheWrite);
  if (inputCoef === 0 && outputCoef === 0 && cacheReadCoef === 0 && cacheWriteCoef === 0) {
    return {
      ...ZERO,
      reference: "缺少平台额度倍率（按 0 计）",
    };
  }
  const input = inputCoef * USD_PER_QUOTA_INPUT;
  const output = (outputCoef || inputCoef) * USD_PER_QUOTA_OUTPUT;
  const cacheRead = cacheReadCoef > 0 ? cacheReadCoef * USD_PER_QUOTA_CACHE_READ : input;
  const cacheWrite = cacheWriteCoef > 0 ? cacheWriteCoef * USD_PER_QUOTA_CACHE_WRITE : 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reference: "按额度倍率估算（基准 DeepSeek V4.1 Flash）",
    source: "",
    estimated: true,
    note: "非第一方精确价目；平台额度系数 × 美元基准的近似估算",
  };
}

// 基础列表的精确匹配规则（从具体到宽泛）。
const CURATED_RULES: Array<{ pattern: RegExp; price: FirstPartyPrice }> = [
  { pattern: /^deepseek-flash(?:-\d+)?$/u, price: DEEPSEEK_FLASH },
  { pattern: /^deepseek-v4\.1-flash(?:-\d+)?$/u, price: DEEPSEEK_FLASH },
  { pattern: /^deepseek-v4-flash/u, price: DEEPSEEK_FLASH },
  { pattern: /^deepseek-v4-pro(?:-\d+)?$/u, price: DEEPSEEK_V4_PRO },
  { pattern: /^glm-5\.3-flash(?:-\d+)?$/u, price: GLM_5_3_FLASH },
  { pattern: /^qwen-flash(?:-\d+)?$/u, price: QWEN4_35B_A3B },
  { pattern: /^qwen4-35b-a3b(?:-\d+)?$/u, price: QWEN4_35B_A3B },
  { pattern: /^qwen-chat$/u, price: QWEN3_8_27B },
  { pattern: /^qwen-reasoner$/u, price: QWEN3_8_27B },
  { pattern: /^qwen3\.8-27b(?:-\d+)?$/u, price: QWEN3_8_27B },
  { pattern: /^qwen3\.8-flash-next(?:-\d+)?$/u, price: QWEN3_8_FLASH },
  { pattern: /^qwen3\.8-flash$/u, price: QWEN3_8_FLASH },
];

export function firstPartyPriceFor(
  modelId: string,
  displayName?: string | null,
  quota?: QuotaCoefficients,
): FirstPartyPrice {
  const id = modelId.trim().toLowerCase();
  for (const rule of CURATED_RULES) {
    if (rule.pattern.test(id)) return rule.price;
  }
  // 个别网关/账号可能返回版本化 ID；再用显示名兜底匹配基础列表。
  const display = (displayName ?? "").toLowerCase();
  if (display.includes("deepseekv4.1") || display.includes("deepseek-v4.1")) return DEEPSEEK_FLASH;
  if (display.includes("deepseek") && display.includes("v4-pro")) return DEEPSEEK_V4_PRO;
  if (display.includes("glm5.3-flash") || display.includes("glm-5.3-flash")) return GLM_5_3_FLASH;
  if (display.includes("qwen4-bf16-35b")) return QWEN4_35B_A3B;
  if (display.includes("qwen3.8-bf16-27b")) return QWEN3_8_27B;
  if (display.includes("qwen3.8-fp8-125b") || display.includes("qwen3.8-flash-next")) return QWEN3_8_FLASH;
  // 其余模型：按额度倍率估算。
  return estimatePriceFromQuota(quota);
}
