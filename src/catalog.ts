/**
 * 模型目录与 Pi 模型定义构建。
 *
 * 官方目录（https://llm.ustc.edu.cn/api/models/public）只用于模型 ID / 显示名 / 上下文等元数据。
 * 模型成本使用第一方 API 公开价目（USD / 百万 Token，见 first-party-prices.ts）；
 * 中科大平台返回的“价格/额度”是平台自定义代币系数，不作为真实货币或 Pi 成本使用。
 * 所有模型调用走 OpenAI Chat Completions 兼容接口：
 *   https://api.llm.ustc.edu.cn/v1/chat/completions
 */
import type { Model, ModelInputModality, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { firstPartyPriceFor, type QuotaCoefficients } from "./first-party-prices.ts";

export const USTC_PROVIDER_ID = "ustc";
export const USTC_API_BASE = "https://api.llm.ustc.edu.cn/v1";
export const PUBLIC_CATALOG_URL = "https://llm.ustc.edu.cn/api/models/public";

export interface CatalogEntry {
  litellm_model_name: string;
  display_name?: string | null;
  mode?: string | null;
  status?: string | null;
  is_visible?: boolean | null;
  context_window?: number | null;
  /** 平台额度系数（自定义代币，不是货币；仅用于未维护模型的倍率估算）。 */
  quota_input?: number | null;
  quota_output?: number | null;
  quota_cache_read?: number | null;
  quota_cache_write?: number | null;
  supplier_unit_name?: string | null;
}

export interface GatewayModelInfo {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface GatewayModelsResult {
  models: GatewayModelInfo[];
  ids: Set<string>;
}

const NON_CHAT_IDS = new Set([
  "decision",
  "qwen-image-2.1",
  "unlimited-ocr",
  "qwen3-embedding",
  "qwen3-reranker",
]);

/** 不展示在 Pi 模型列表中的条目：自动路由别名、已下架模型。 */
const EXCLUDED_MODEL_IDS = new Set([
  "smart/default",
  "smart/reasoning",
  "k3",
  "kimi-k3",
]);

/** 基础列表的展示优先级：日常模型优先，其余模型排后。 */
const BASE_MODEL_ORDER = [
  "deepseek-flash",
  "qwen-flash",
  "glm-5.3-flash",
  "qwen-chat",
  "qwen-reasoner",
  "qwen3.8-flash-next",
  "deepseek-v4-pro",
];

const KNOWN_MAX_OUTPUT: Record<string, number> = {
  "deepseek-flash": 393216,
  "qwen-flash": 262144,
  "qwen-chat": 131072,
  "qwen-reasoner": 131072,
  "glm-5.3-flash": 131072,
};

const FALLBACK_CONTEXT_WINDOW = 262144;
const FALLBACK_MAX_TOKENS = 32768;

const USTC_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: true,
  maxTokensField: "max_tokens",
  supportsStrictMode: false,
  // 网关返回 reasoning_content；多轮工具调用时回传空 reasoning_content 兼容 DeepSeek 系模型。
  requiresReasoningContentOnAssistantMessages: true,
  supportsMidConvoSystemMessages: false,
  supportsMidConvoToolAdditions: false,
  thinkingFormat: "openai",
} as const;

function nonnegative(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function positiveInt(value: unknown): number | null {
  const n = nonnegative(value);
  return n !== null && n > 0 ? Math.floor(n) : null;
}

function inferInputModalities(id: string): ModelInputModality[] {
  const lower = id.toLowerCase();
  if (lower.startsWith("smart/")) return ["text"];
  if (
    lower.includes("qwen") ||
    lower.includes("deepseek") ||
    lower.includes("glm") ||
    lower.startsWith("k3")
  ) {
    return ["text", "image"];
  }
  return ["text"];
}

function thinkingLevelMapFor(id: string): ThinkingLevelMap {
  const lower = id.toLowerCase();
  const map: ThinkingLevelMap = {
    off: "none",
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  };
  if (lower === "deepseek-flash" || lower === "qwen-flash") {
    map.max = "max";
  }
  if (lower === "qwen-flash" || lower === "qwen-reasoner") {
    map.xhigh = "xhigh";
  }
  return map;
}

function isChatEntry(entry: CatalogEntry | undefined): boolean {
  if (!entry) return true;
  if (entry.mode && entry.mode !== "chat") return false;
  return true;
}

function isVisiblePublished(entry: CatalogEntry): boolean {
  if (entry.status && entry.status !== "published") return false;
  if (entry.is_visible === false) return false;
  return true;
}

/**
 * 解析公开模型目录。只保留结构完整的条目，不抛出格式异常。
 */
export function parsePublicCatalog(document: unknown): CatalogEntry[] {
  if (!Array.isArray(document)) return [];
  const entries: CatalogEntry[] = [];
  for (const item of document) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = record.litellm_model_name;
    if (typeof id !== "string" || id.trim() === "") continue;
    entries.push({
      litellm_model_name: id.trim(),
      display_name: typeof record.display_name === "string" ? record.display_name : null,
      mode: typeof record.mode === "string" ? record.mode : null,
      status: typeof record.status === "string" ? record.status : null,
      is_visible: typeof record.is_visible === "boolean" ? record.is_visible : null,
      context_window: positiveInt(record.context_window),
      // 平台公开目录里的 price 字段是平台自定义额度系数，不是真实货币价格。
      quota_input: nonnegative(record.input_price_per_million_tokens),
      quota_output: nonnegative(record.output_price_per_million_tokens),
      quota_cache_read: nonnegative(record.cache_read_input_price_per_million_tokens),
      quota_cache_write: nonnegative(record.cache_creation_input_price_per_million_tokens),
      supplier_unit_name: typeof record.supplier_unit_name === "string" ? record.supplier_unit_name : null,
    });
  }
  return entries;
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readJsonResponse(response: Response, limit = 2 << 20): Promise<unknown> {
  const text = await response.text();
  if (text.length > limit) throw new Error(`响应超过 ${limit} 字节上限`);
  if (text.trim() === "") return null;
  return JSON.parse(text);
}

/** 拉取官方模型目录（无需认证）。失败时抛错，由调用方回退到静态快照。 */
export async function fetchPublicCatalog(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  url: string = PUBLIC_CATALOG_URL,
): Promise<CatalogEntry[]> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": "pi-ustc-subscription/0.1" },
    signal: timeoutSignal(signal, 15_000),
  });
  if (!response.ok) {
    throw new Error(`官方模型目录请求失败 (HTTP ${response.status})`);
  }
  return parsePublicCatalog(await readJsonResponse(response));
}

/** 用凭据调用网关 `/v1/models`，取得该 Key 实际可调用的模型列表。 */
export async function fetchGatewayModels(
  apiKey: string,
  baseUrl: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<GatewayModelsResult> {
  const base = baseUrl.replace(/\/+$/u, "");
  const url = `${base}/models`;
  const response = await fetchImpl(url, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json",
      "user-agent": "pi-ustc-subscription/0.1",
    },
    signal: timeoutSignal(signal, 15_000),
  });
  if (!response.ok) {
    throw new Error(`模型列表请求失败 (HTTP ${response.status})`);
  }
  const document = await readJsonResponse(response);
  const data = (document as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error("模型列表响应格式无效");
  const models: GatewayModelInfo[] = [];
  const ids = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = record.id;
    if (typeof id !== "string" || id.trim() === "") continue;
    const trimmed = id.trim();
    if (NON_CHAT_IDS.has(trimmed) || EXCLUDED_MODEL_IDS.has(trimmed)) continue;
    const mode = record.mode;
    if (typeof mode === "string" && mode !== "chat") continue;
    const maxInput = positiveInt(record.max_input_tokens);
    const maxOutput = positiveInt(record.max_output_tokens);
    models.push({
      id: trimmed,
      ...(maxInput ? { contextWindow: maxInput } : {}),
      ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
    });
    ids.add(trimmed);
  }
  return { models, ids };
}

export interface BuildModelsOptions {
  snapshot: CatalogEntry[];
  publicEntries?: CatalogEntry[] | null;
  gatewayModels?: GatewayModelInfo[] | null;
  authorizedIds?: ReadonlySet<string> | null;
  baseUrl?: string;
  providerId?: string;
}

/**
 * 合并快照 + 在线官方目录 + 网关实际模型列表，生成 Pi 模型定义。
 * - 价格始终取自官方目录；官方未公布价格的模型按 0 计并保留，不臆造价格。
 * - 授权列表为空或不可用时保留完整目录，避免把可用模型全部隐藏。
 */
export function buildUstcModels(options: BuildModelsOptions): Model<"openai-completions">[] {
  const providerId = options.providerId ?? USTC_PROVIDER_ID;
  const baseUrl = options.baseUrl ?? USTC_API_BASE;
  const catalog = new Map<string, CatalogEntry>();
  for (const entry of options.snapshot) {
    if (entry && typeof entry.litellm_model_name === "string") catalog.set(entry.litellm_model_name, entry);
  }
  for (const entry of options.publicEntries ?? []) {
    if (entry && typeof entry.litellm_model_name === "string") catalog.set(entry.litellm_model_name, entry);
  }
  // 同一显示名的不同部署（如某些副本 context_window 为 null）共享已知上下文长度。
  const contextByDisplayName = new Map<string, number>();
  for (const entry of catalog.values()) {
    if (entry.mode && entry.mode !== "chat") continue;
    const display = entry.display_name?.trim();
    const context = positiveInt(entry.context_window);
    if (!display || !context) continue;
    const previous = contextByDisplayName.get(display) ?? 0;
    if (context > previous) contextByDisplayName.set(display, context);
  }

  const gatewayById = new Map<string, GatewayModelInfo>();
  for (const model of options.gatewayModels ?? []) {
    if (model && typeof model.id === "string" && model.id.trim() !== "") {
      gatewayById.set(model.id.trim(), model);
    }
  }

  const authorized = options.authorizedIds && options.authorizedIds.size > 0 ? options.authorizedIds : null;
  const ids = new Set<string>();
  if (authorized) {
    for (const id of authorized) ids.add(id);
  } else {
    for (const id of catalog.keys()) ids.add(id);
    for (const id of gatewayById.keys()) ids.add(id);
  }

  const models: Model<"openai-completions">[] = [];
  for (const id of ids) {
    if (NON_CHAT_IDS.has(id) || EXCLUDED_MODEL_IDS.has(id)) continue;
    const entry = catalog.get(id);
    if (!isChatEntry(entry)) continue;
    const explicitlyAuthorized = Boolean(options.authorizedIds?.has(id));
    if (entry && !isVisiblePublished(entry) && !explicitlyAuthorized) continue;
    const gateway = gatewayById.get(id);
    const display = entry?.display_name?.trim() || gateway?.name?.trim() || id;
    const quota: QuotaCoefficients | undefined = entry
      ? {
          input: entry.quota_input,
          output: entry.quota_output,
          cacheRead: entry.quota_cache_read,
          cacheWrite: entry.quota_cache_write,
        }
      : undefined;
    const price = firstPartyPriceFor(id, display, quota);
    const input = price.input;
    const output = price.output;
    const cacheRead = price.cacheRead;
    const cacheWrite = price.cacheWrite;

    const contextWindow =
      positiveInt(gateway?.contextWindow) ??
      positiveInt(entry?.context_window) ??
      (display ? (contextByDisplayName.get(display) ?? null) : null) ??
      FALLBACK_CONTEXT_WINDOW;

    const knownMax = KNOWN_MAX_OUTPUT[id] ?? FALLBACK_MAX_TOKENS;
    const maxTokens = Math.max(
      1024,
      Math.min(
        positiveInt(gateway?.maxOutputTokens) ?? knownMax,
        Math.max(1024, contextWindow),
      ),
    );

    models.push({
      id,
      name: display,
      api: "openai-completions",
      provider: providerId,
      baseUrl,
      reasoning: true,
      input: inferInputModalities(id),
      cost: { input, output, cacheRead, cacheWrite },
      contextWindow,
      maxTokens,
      thinkingLevelMap: thinkingLevelMapFor(id),
      compat: { ...USTC_COMPAT },
      type: "chat",
    });
  }

  // 基础列表优先且按固定顺序；其余模型保持稳定顺序。
  const rankOf = (id: string): number => {
    const base = BASE_MODEL_ORDER.indexOf(id);
    if (base >= 0) return base;
    // deepseek-flash-2/3 等同系列别名排在基础 deepseek-flash 之后
    if (/^deepseek-flash-\d+$/u.test(id)) return BASE_MODEL_ORDER.length + Number(id.split("-").pop());
    return BASE_MODEL_ORDER.length + 100;
  };
  const order = authorized ? [...authorized] : [...ids];
  const index = new Map(order.map((id, i) => [id, i]));
  models.sort((a, b) => {
    const ra = rankOf(a.id);
    const rb = rankOf(b.id);
    if (ra !== rb) return ra - rb;
    const ia = index.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const ib = index.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a.id.localeCompare(b.id);
  });
  return models;
}

export function modelById(
  models: readonly Model<"openai-completions">[],
  id: string | undefined,
): Model<"openai-completions"> | undefined {
  if (!id) return undefined;
  return models.find((model) => model.id === id);
}
