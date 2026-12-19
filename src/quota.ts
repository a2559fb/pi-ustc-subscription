/**
 * 中科大额度查询解析与展示。
 *
 * 数据来源：
 *   - API Key: GET https://api.llm.ustc.edu.cn/key/info
 *       info.budget_limits[] + info.budget_limits_usage[<duration>].current_spend
 *   - 统一认证: GET https://id.ustc.edu.cn/ai/api/v1/usage
 *       key.budget_windows[] + account（账户级共享 24h）
 *
 * 平台额度是自定义代币（不是人民币，也不是 token 数），界面仅按百分比展示。
 * 各窗口约束同一份消费，可用额度取各窗口剩余比例的最小值。
 * 模型成本使用第一方 API 价目（见 first-party-prices.ts），与平台额度无关。
 */
import type { Model } from "@earendil-works/pi-ai";

export type QuotaMode = "oauth" | "apikey";

export interface QuotaWindow {
  id: string;
  scope: string;
  label: string;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  status?: string | null;
}

export interface QuotaSnapshot {
  mode: QuotaMode;
  source: "usage" | "key-info" | "mixed";
  fetchedAt: number;
  dataUpdatedAt?: string | null;
  windows: QuotaWindow[];
  platformScope?: string | null;
  rpmLimit?: number | null;
  maxParallelRequests?: number | null;
  accountLabel?: string | null;
  stale?: boolean;
  error?: string | null;
}

export interface KeyInfoParsed {
  windows: QuotaWindow[];
  platformScope: string | null;
  alias: string | null;
  status: string | null;
  blocked: boolean;
  rpmLimit: number | null;
  maxParallelRequests: number | null;
  spendCounter: number | null;
}

export interface UsageParsed {
  windows: QuotaWindow[];
  status: string | null;
  freshness: string | null;
  dataUpdatedAt: string | null;
  rpmLimit: number | null;
  maxParallelRequests: number | null;
}

export interface ThemeLike {
  fg?(color: string, text: string): string;
  bold?(text: string): string;
}

export type QuotaResetFormat = "compact" | "clock" | "both";

export interface QuotaThresholdColor {
  at: number;
  color: string;
}

export interface QuotaStatusColors {
  normal: string;
  warning: QuotaThresholdColor;
  critical: QuotaThresholdColor;
}

/** 页脚状态栏样式，字段与 pi-usage 的 usage.json display 配置兼容。 */
export interface QuotaStatusStyle {
  enabled: boolean;
  /** 可选：只在 providers.ustc.windows 中显式配置时使用（USTC 窗口 ID 为 3h/12h/24h）。 */
  windows?: readonly string[];
  format: string;
  separator: string;
  resetFormat: QuotaResetFormat;
  staleMarker: string | false;
  colors: false | QuotaStatusColors;
}

const DEFAULT_QUOTA_STATUS_COLORS: QuotaStatusColors = {
  normal: "dim",
  warning: { at: 80, color: "warning" },
  critical: { at: 90, color: "error" },
};

/** 与 pi-usage 默认值一致；实际运行时优先读取本机 usage.json 的 display 配置。 */
export const DEFAULT_QUOTA_STATUS_STYLE: QuotaStatusStyle = {
  enabled: true,
  format: "{percent}%/{label} ↺{reset}",
  separator: " ",
  resetFormat: "compact",
  staleMarker: "(stale)",
  colors: DEFAULT_QUOTA_STATUS_COLORS,
};

export interface QuotaModelLike {
  id: string;
  name?: string;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** 价目来源说明（第一方模型或额度倍率估算）。 */
  priceReference?: string;
  priceEstimated?: boolean;
}

export function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toPositiveNumber(value: unknown): number | null {
  const n = toNumber(value);
  return n !== null && n > 0 ? n : null;
}

function toIsoTime(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value >= 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** 重置时间：优先上游 reset_at；缺失时用上游 resets_in_seconds 相对当前时刻推算。 */
function toResetIso(item: Record<string, unknown>, now: number): string | null {
  const resetAt = toIsoTime(item.reset_at);
  if (resetAt) return resetAt;
  const seconds = toNumber(item.resets_in_seconds);
  if (seconds !== null && seconds >= 0) {
    const date = new Date(now + seconds * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function windowId(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "1d") return "24h";
  return trimmed;
}

function scopeLabel(scope: string, shared: boolean): string {
  switch (scope) {
    case "key":
      return "Key";
    case "user":
      return shared ? "用户共享" : "用户";
    case "project":
      return shared ? "项目共享" : "项目";
    case "account":
      return shared ? "账户共享" : "账户";
    default:
      return shared ? `${scope} 共享` : scope;
  }
}

/** 解析 `/key/info` 的 info 对象（或整个响应）。 */
export function parseKeyInfoDocument(document: unknown): KeyInfoParsed {
  const root = document && typeof document === "object" ? (document as Record<string, unknown>) : {};
  const info =
    root.info && typeof root.info === "object" ? (root.info as Record<string, unknown>) : root;
  const metadata =
    info.metadata && typeof info.metadata === "object" ? (info.metadata as Record<string, unknown>) : {};
  const platformScope =
    typeof metadata.platform_budget_scope === "string" ? metadata.platform_budget_scope : null;
  const limits = Array.isArray(info.budget_limits) ? info.budget_limits : [];
  const usage =
    info.budget_limits_usage && typeof info.budget_limits_usage === "object"
      ? (info.budget_limits_usage as Record<string, unknown>)
      : {};
  const windows: QuotaWindow[] = [];
  for (const raw of limits) {
    if (!raw || typeof raw !== "object") continue;
    const limit = raw as Record<string, unknown>;
    const id = windowId(limit.budget_duration);
    const max = toPositiveNumber(limit.max_budget);
    if (!id || max === null) continue;
    const entryRaw = usage[id] ?? usage[limit.budget_duration as string];
    const entry =
      entryRaw && typeof entryRaw === "object" ? (entryRaw as Record<string, unknown>) : undefined;
    let used = toNumber(entry?.current_spend);
    if (used === null) used = toNumber(entry?.spend);
    const remainingRaw = toNumber(limit.remaining_budget);
    if (used === null && remainingRaw !== null) used = max - remainingRaw;
    windows.push({
      id,
      scope: "key",
      label: scopeLabel("key", false),
      used,
      limit: max,
      remaining: used === null ? null : max - used,
      resetAt: toIsoTime(limit.reset_at),
      status: entry ? null : "unknown",
    });
  }
  if (windows.length === 0) {
    const max = toPositiveNumber(info.max_budget);
    if (max !== null) {
      const id = windowId(info.budget_duration) ?? "24h";
      const used = toNumber(info.spend);
      windows.push({
        id,
        scope: "key",
        label: scopeLabel("key", false),
        used,
        limit: max,
        remaining: used === null ? null : max - used,
        resetAt: toIsoTime(info.budget_reset_at),
        status: null,
      });
    }
  }
  return {
    windows,
    platformScope,
    alias: typeof info.key_alias === "string" ? info.key_alias : null,
    status: typeof info.status === "string" ? info.status : null,
    blocked: info.blocked === true || info.soft_budget_cooldown === true,
    rpmLimit: toPositiveNumber(info.rpm_limit),
    maxParallelRequests: toPositiveNumber(info.max_parallel_requests),
    spendCounter: toNumber(info.spend),
  };
}

/** 解析 `/ai/api/v1/usage` 文档。重置时间只读上游字段，不按 3h/12h 自行推算边界。 */
export function parseUsageDocument(document: unknown, now: number = Date.now()): UsageParsed {
  const root = document && typeof document === "object" ? (document as Record<string, unknown>) : {};
  const overallStatus = typeof root.status === "string" ? root.status : null;
  const freshness = typeof root.freshness === "string" ? root.freshness : null;
  const dataUpdatedAt = toIsoTime(root.data_updated_at);
  const overallReady =
    (overallStatus === null || overallStatus === "ok" || overallStatus === "partial") &&
    (freshness === null || freshness === "fresh");
  if (!overallReady) {
    return { windows: [], status: overallStatus, freshness, dataUpdatedAt, rpmLimit: null, maxParallelRequests: null };
  }
  const key = root.key && typeof root.key === "object" ? (root.key as Record<string, unknown>) : {};
  const windows: QuotaWindow[] = [];
  const rateLimits =
    key.rate_limits && typeof key.rate_limits === "object"
      ? (key.rate_limits as Record<string, unknown>)
      : {};
  const keyReady = key.usage_status === undefined || key.usage_status === null || key.usage_status === "ok" || key.usage_status === "partial";
  if (keyReady) {
    for (const raw of Array.isArray(key.budget_windows) ? key.budget_windows : []) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      if (item.limit_status === "unlimited") continue;
      if (item.status && item.status !== "ok") continue;
      if (item.error_code) continue;
      if (item.freshness && item.freshness !== "fresh") continue;
      const id = windowId(item.budget_duration);
      const limit = toPositiveNumber(item.max_budget);
      if (!id || limit === null) continue;
      let used = toNumber(item.current_spend);
      if (used === null) used = toNumber(item.spend);
      const remainingBudget = toNumber(item.remaining_budget);
      if (used === null && remainingBudget !== null) used = limit - remainingBudget;
      windows.push({
        id,
        scope: "key",
        label: scopeLabel("key", false),
        used,
        limit,
        remaining: used === null ? null : limit - used,
        resetAt: toResetIso(item, now),
        status: typeof item.status === "string" ? item.status : null,
      });
    }
  }
  const account = root.account;
  if (account && typeof account === "object") {
    const item = account as Record<string, unknown>;
    if (item.limit_status !== "unlimited" && (!item.status || item.status === "ok") && !item.error_code) {
      if (!item.freshness || item.freshness === "fresh") {
        const limit = toPositiveNumber(item.max_budget);
        if (limit !== null) {
          const id = windowId(item.budget_duration) ?? "24h";
          let used = toNumber(item.spend);
          const remainingBudget = toNumber(item.remaining_budget);
          if (used === null && remainingBudget !== null) used = limit - remainingBudget;
          const scope = typeof item.scope === "string" ? item.scope : "account";
          const shared = item.shared === true;
          windows.push({
            id,
            scope,
            label: scopeLabel(scope, shared),
            used,
            limit,
            remaining: used === null ? null : limit - used,
            resetAt: toResetIso(item, now),
            status: typeof item.status === "string" ? item.status : null,
          });
        }
      }
    }
  }
  return {
    windows,
    status: overallStatus,
    freshness,
    dataUpdatedAt,
    rpmLimit: toPositiveNumber(rateLimits.rpm_limit),
    maxParallelRequests: toPositiveNumber(rateLimits.max_parallel_requests),
  };
}

export interface MergeQuotaOptions {
  mode: QuotaMode;
  keyInfo?: KeyInfoParsed | null;
  usage?: UsageParsed | null;
  fetchedAt?: number;
  accountLabel?: string | null;
}

/** 合并两个接口的窗口：Key 级优先用实时的 /key/info，24h 账户窗口来自官方 usage。 */
export function mergeQuotaSnapshot(options: MergeQuotaOptions): QuotaSnapshot {
  const keyInfo = options.keyInfo ?? null;
  const usage = options.usage ?? null;
  const windows: QuotaWindow[] = [];
  const seenKey = new Set<string>();
  for (const window of keyInfo?.windows ?? []) {
    windows.push(window);
    if (window.scope === "key") seenKey.add(window.id);
  }
  for (const window of usage?.windows ?? []) {
    if (window.scope === "key" && seenKey.has(window.id)) continue;
    windows.push(window);
  }
  const order = new Map([
    ["3h", 0],
    ["12h", 1],
    ["24h", 2],
  ]);
  windows.sort((a, b) => {
    const oa = order.get(a.id) ?? 99;
    const ob = order.get(b.id) ?? 99;
    if (oa !== ob) return oa - ob;
    if (a.scope === b.scope) return 0;
    return a.scope === "key" ? -1 : 1;
  });
  const usedKey = (keyInfo?.windows.length ?? 0) > 0;
  const usedUsage = (usage?.windows.length ?? 0) > 0;
  const source =
    usedKey && usedUsage ? "mixed" : usedUsage ? "usage" : usedKey ? "key-info" : "key-info";
  const scope =
    keyInfo?.platformScope ??
    (usage?.windows.find((w) => w.scope !== "key")?.scope ?? null);
  return {
    mode: options.mode,
    source,
    fetchedAt: options.fetchedAt ?? Date.now(),
    dataUpdatedAt: usage?.dataUpdatedAt ?? null,
    windows,
    platformScope: scope,
    rpmLimit: keyInfo?.rpmLimit ?? usage?.rpmLimit ?? null,
    maxParallelRequests: keyInfo?.maxParallelRequests ?? usage?.maxParallelRequests ?? null,
    accountLabel: options.accountLabel ?? keyInfo?.alias ?? null,
    stale: false,
    error: null,
  };
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** 调用网关 `/key/info`（仅 API Key/网关 Key 可用）。 */
export async function fetchKeyInfo(
  apiKey: string,
  baseUrl: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<KeyInfoParsed> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const root = baseUrl.replace(/\/+$/u, "").replace(/\/v1$/iu, "");
  const response = await fetchImpl(`${root}/key/info`, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json",
      "user-agent": "pi-ustc-subscription/0.1",
    },
    signal: timeoutSignal(options.signal, 12_000),
  });
  const text = await response.text();
  let document: unknown = null;
  try {
    document = text.trim() ? JSON.parse(text) : null;
  } catch {
    document = null;
  }
  if (!response.ok) {
    const detail =
      document && typeof document === "object"
        ? JSON.stringify(document).slice(0, 200)
        : text.slice(0, 200);
    throw new Error(`额度查询失败 (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  return parseKeyInfoDocument(document);
}

const SHANGHAI_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const SHANGHAI_SHORT = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatTime(iso: string | null, short = false): string {
  if (!iso) return "未知";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知";
  const parts = (short ? SHANGHAI_SHORT : SHANGHAI_TIME).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const clock = `${get("hour")}:${get("minute")}`;
  const day = `${get("month")}-${get("day")}`;
  return short ? `${day} ${clock}` : `${get("year")}-${day} ${clock}:${get("second")}`;
}

export function formatCountdown(iso: string | null, now = Date.now()): string {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "-";
  const delta = ms - now;
  if (delta <= 0) return "已到重置";
  const totalMinutes = Math.floor(delta / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** 平台额度只显示百分比：剩余比例（0–100，越低越危险）。 */
function remainingPercentOf(window: QuotaWindow): number | null {
  if (window.remaining === null || window.limit === null || window.limit <= 0) return null;
  const percent = (window.remaining / window.limit) * 100;
  if (!Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, percent));
}

function usedPercentOf(window: QuotaWindow): number | null {
  if (window.used === null || window.limit === null || window.limit <= 0) return null;
  const percent = (window.used / window.limit) * 100;
  return Number.isFinite(percent) ? Math.max(0, percent) : null;
}

function formatPercentValue(value: number | null, digits = 1): string {
  if (value === null) return "-";
  return `${value.toFixed(digits)}%`;
}

function formatUsedPercent(window: QuotaWindow): string {
  return formatPercentValue(usedPercentOf(window), 1);
}

function formatRemainingPercent(window: QuotaWindow, digits = 1): string {
  return formatPercentValue(remainingPercentOf(window), digits);
}

function usedRatioOf(window: QuotaWindow): number | null {
  if (window.used === null || window.limit === null || window.limit <= 0) return null;
  return window.used / window.limit;
}

export type QuotaSeverity = "success" | "warning" | "error";

export function snapshotSeverity(snapshot: QuotaSnapshot): QuotaSeverity {
  let minRemainingRatio: number | null = null;
  for (const window of snapshot.windows) {
    if (window.limit === null || window.limit <= 0) continue;
    const remaining = window.remaining;
    if (remaining === null) continue;
    if (remaining <= 0) return "error";
    const ratio = remaining / window.limit;
    if (minRemainingRatio === null || ratio < minRemainingRatio) minRemainingRatio = ratio;
  }
  if (minRemainingRatio === null) return "success";
  if (minRemainingRatio <= 0.1) return "error";
  if (minRemainingRatio <= 0.3) return "warning";
  return "success";
}

function worstWindowById(windows: QuotaWindow[]): QuotaWindow[] {
  const order = ["3h", "12h", "24h"];
  const chosen = new Map<string, QuotaWindow>();
  for (const window of windows) {
    const current = chosen.get(window.id);
    if (!current) {
      chosen.set(window.id, window);
      continue;
    }
    const a = usedRatioOf(window);
    const b = usedRatioOf(current);
    if (a !== null && (b === null || a > b)) chosen.set(window.id, window);
  }
  return [...chosen.values()].sort((a, b) => {
    const oa = order.indexOf(a.id);
    const ob = order.indexOf(b.id);
    return (oa < 0 ? 99 : oa) - (ob < 0 ? 99 : ob);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readNonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function readResetFormat(value: unknown): QuotaResetFormat | undefined {
  return value === "compact" || value === "clock" || value === "both" ? value : undefined;
}

function readThresholdColor(value: unknown, fallback: QuotaThresholdColor): QuotaThresholdColor {
  const source = isRecord(value) ? value : {};
  const rawAt = source.at;
  const at =
    typeof rawAt === "number" && Number.isFinite(rawAt) && rawAt >= 0 && rawAt <= 100 ? rawAt : fallback.at;
  const color = readNonEmptyText(source.color) ?? fallback.color;
  return { at, color };
}

function applyDisplayOverrides(style: QuotaStatusStyle, source: Record<string, unknown>): QuotaStatusStyle {
  const next: QuotaStatusStyle = { ...style };
  const format = readNonEmptyText(source.format);
  if (format !== undefined) next.format = format;
  if (typeof source.separator === "string") next.separator = source.separator;
  const resetFormat = readResetFormat(source.resetFormat);
  if (resetFormat !== undefined) next.resetFormat = resetFormat;
  if (source.staleMarker === false) next.staleMarker = false;
  else {
    const marker = readNonEmptyText(source.staleMarker);
    if (marker !== undefined) next.staleMarker = marker;
  }
  if (source.colors === false) next.colors = false;
  else if (isRecord(source.colors)) {
    const base = next.colors === false ? DEFAULT_QUOTA_STATUS_COLORS : next.colors;
    const normal = readNonEmptyText(source.colors.normal) ?? base.normal;
    next.colors = {
      normal,
      warning: readThresholdColor(source.colors.warning, base.warning),
      critical: readThresholdColor(source.colors.critical, base.critical),
    };
  }
  return next;
}

/**
 * 读取与 pi-usage 相同结构的 usage.json，继承顶层 display 与 providers.ustc 覆盖。
 * 顶层 windows 属于 pi-usage 的窗口 ID（如 fiveHour/weekly），不会套用到 USTC；
 * 仅 providers.ustc.windows 可显式选择 3h/12h/24h。
 */
export function parseQuotaStatusStyle(document: unknown): QuotaStatusStyle {
  const root = isRecord(document) ? document : {};
  const display = isRecord(root.display) ? root.display : {};
  const providers = isRecord(root.providers) ? root.providers : {};
  const provider = isRecord(providers.ustc) ? providers.ustc : {};
  const providerDisplay = isRecord(provider.display) ? provider.display : {};

  let style = applyDisplayOverrides(DEFAULT_QUOTA_STATUS_STYLE, display);
  style = applyDisplayOverrides(style, providerDisplay);
  if (typeof display.status === "boolean") style.enabled = display.status;
  if (typeof provider.enabled === "boolean") style.enabled = style.enabled && provider.enabled;
  if (Array.isArray(provider.windows)) {
    const ids = provider.windows
      .map(readNonEmptyText)
      .filter((id): id is string => id !== undefined)
      .map((id) => id.toLowerCase());
    style.windows = ids;
  }
  return style;
}

function orderStatusWindows(
  windows: readonly QuotaWindow[],
  selected: readonly string[] | undefined,
): QuotaWindow[] {
  if (!selected) return [...windows];
  const byId = new Map<string, QuotaWindow>();
  for (const window of windows) {
    const id = window.id.toLowerCase();
    if (!byId.has(id)) byId.set(id, window);
  }
  return selected.flatMap((id) => {
    const window = byId.get(id.toLowerCase());
    return window ? [window] : [];
  });
}

function formatStatusReset(resetAt: string | null, format: QuotaResetFormat, now = Date.now()): string | undefined {
  if (!resetAt) return undefined;
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) return undefined;
  const seconds = Math.max(0, Math.round((ms - now) / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const countdown = days ? `${days}d${hours}h` : hours ? `${hours}h${minutes}m` : `${minutes}m`;
  if (format === "compact") return countdown;
  const clock = new Date(ms).toLocaleTimeString(undefined, {
    ...(seconds > 86_400 ? { weekday: "short" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  });
  return format === "both" ? `${countdown} (${clock})` : clock;
}

function selectedStatusColor(
  colors: false | QuotaStatusColors,
  usedPercent: number,
): { color: string; fallback: string } | undefined {
  if (!colors) return undefined;
  const used = Math.round(usedPercent);
  if (used >= colors.critical.at) return { color: colors.critical.color, fallback: "error" };
  if (used >= colors.warning.at) return { color: colors.warning.color, fallback: "warning" };
  return { color: colors.normal, fallback: "dim" };
}

function applyStatusColor(
  theme: ThemeLike | undefined,
  text: string,
  selected: { color: string; fallback: string } | undefined,
): string {
  if (!selected || !theme?.fg) return text;
  try {
    return theme.fg(selected.color, text);
  } catch {
    try {
      return theme.fg(selected.fallback, text);
    } catch {
      return text;
    }
  }
}

/**
 * 页脚状态栏文本：按 pi-usage 的 display 配置渲染每个窗口
 * （默认 `{remaining}%/{label} · {reset}` + `{separator}` + compact 倒计时 + 逐窗口颜色）。
 */
export function formatQuotaStatus(
  snapshot: QuotaSnapshot | undefined,
  theme?: ThemeLike,
  style: QuotaStatusStyle = DEFAULT_QUOTA_STATUS_STYLE,
  now = Date.now(),
): string | undefined {
  if (!style.enabled) return undefined;
  if (!snapshot || snapshot.windows.length === 0) {
    if (snapshot?.error) {
      const text = "USTC 额度不可用";
      return theme?.fg ? theme.fg("warning", text) : text;
    }
    return undefined;
  }
  const windows = orderStatusWindows(worstWindowById(snapshot.windows), style.windows);
  const staleMarker = snapshot.stale && style.staleMarker ? style.staleMarker : "";
  const parts: string[] = [];
  for (const window of windows) {
    const usedPercent = usedPercentOf(window);
    if (usedPercent === null) continue;
    const used = Math.round(usedPercent);
    const remaining = Math.max(0, 100 - used);
    const reset = formatStatusReset(window.resetAt, style.resetFormat, now);
    let text = style.format;
    if (reset !== undefined) text = text.replaceAll("{reset}", reset);
    else text = text.replace(/\s*[^\w\s{}%]*\{reset\}/gu, "");
    text = text
      .replaceAll("{percent}", String(used))
      .replaceAll("{remaining}", String(remaining))
      .replaceAll("{label}", window.id)
      .replace(/(\s*)\{stale\}/gu, (_match, space: string) => (staleMarker ? space + staleMarker : ""))
      .trim();
    if (!text) continue;
    const color = selectedStatusColor(style.colors, usedPercent);
    parts.push(applyStatusColor(theme, text, color));
  }
  if (parts.length === 0) return undefined;
  const suffix = staleMarker && !style.format.includes("{stale}") ? ` ${staleMarker}` : "";
  return parts.join(style.separator) + suffix;
}

function cellWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width +=
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
        ? 2
        : 1;
  }
  return width;
}

function padCell(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - cellWidth(text)));
}

function formatTable(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, index) => Math.max(...rows.map((row) => cellWidth(row[index] ?? ""))));
  return rows.map((row) =>
    row
      .map((cell, index) => padCell(cell ?? "", widths[index]!))
      .join("  ")
      .replace(/\s+$/u, ""),
  );
}

export interface QuotaPanelOptions {
  theme?: ThemeLike;
  now?: number;
}

function formatRate(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Number(value.toFixed(6)));
}

/** 生成 `/ustc-quota` 详细面板文本行（额度按百分比显示，不显示平台代币或人民币金额）。 */
export function formatQuotaPanel(
  snapshot: QuotaSnapshot,
  model: QuotaModelLike | null | undefined,
  options: QuotaPanelOptions = {},
): string[] {
  const now = options.now ?? Date.now();
  const theme = options.theme;
  const bold = (text: string) => (theme?.bold ? theme.bold(text) : text);
  const fg = (color: string, text: string) => (theme?.fg ? theme.fg(color, text) : text);

  const lines: string[] = [];
  lines.push(bold(fg("accent", "中国科大词元计划 · 额度")));
  const modeLabel = snapshot.mode === "oauth" ? "统一身份认证" : "API Key";
  const sourceLabel =
    snapshot.source === "mixed" ? "usage + /key/info" : snapshot.source === "usage" ? "官方 usage" : "/key/info";
  const meta: string[] = [`方式: ${modeLabel}`, `数据源: ${sourceLabel}`];
  if (snapshot.accountLabel) meta.push(`账号: ${snapshot.accountLabel}`);
  if (snapshot.rpmLimit) meta.push(`RPM: ${snapshot.rpmLimit}`);
  if (snapshot.maxParallelRequests) meta.push(`并发: ${snapshot.maxParallelRequests}`);
  lines.push(meta.join(" · "));
  const updated = snapshot.dataUpdatedAt ?? new Date(snapshot.fetchedAt).toISOString();
  lines.push(
    `快照更新: ${formatTime(updated)}（北京时间）` +
      (snapshot.platformScope ? ` · 预算作用域: ${snapshot.platformScope}` : ""),
  );
  if (snapshot.stale) lines.push(fg("warning", "最近一次刷新失败，以下为上一次有效数据。"));
  lines.push("");

  if (snapshot.windows.length === 0) {
    lines.push(fg("error", snapshot.error ? `额度不可用: ${snapshot.error}` : "没有可显示的额度窗口。"));
    return lines;
  }

  const table: string[][] = [["窗口", "范围", "已用%", "剩余%", "重置时间(北京)", "倒计时"]];
  for (const window of snapshot.windows) {
    table.push([
      window.id,
      window.label,
      formatUsedPercent(window),
      formatRemainingPercent(window),
      formatTime(window.resetAt, true),
      formatCountdown(window.resetAt, now),
    ]);
  }
  lines.push(...formatTable(table));
  lines.push("");

  if (model) {
    const rates = model.cost;
    const label = model.priceEstimated ? "按额度倍率估算" : "第一方参考价";
    const ref = model.priceReference ? `（${model.priceReference}）` : "";
    lines.push(
      `当前模型 ${model.id} ${label}${ref}（USD/百万 Token）：输入 $${formatRate(rates.input)} · 输出 $${formatRate(rates.output)} · 缓存读 $${formatRate(rates.cacheRead)} · 缓存写 $${formatRate(rates.cacheWrite)}`,
    );
    lines.push("");
  }

  if (snapshot.mode === "apikey" && !snapshot.windows.some((w) => w.id === "24h")) {
    lines.push(
      fg(
        "warning",
        "提示: API Key 的 /key/info 只返回 Key 级窗口（3h/12h）。账户级 24h 共享额度需使用统一身份认证登录（/login ustc）后读取官方 usage 接口。",
      ),
    );
  }
  if (snapshot.mode === "oauth" && !snapshot.windows.some((w) => w.id === "24h")) {
    lines.push(
      fg(
        "warning",
        "提示: 官方 usage 快照暂未包含账户级 24h 窗口；请稍后按 r 刷新，或到平台控制台确认。",
      ),
    );
  }
  lines.push(
    fg(
      "dim",
      "说明: 平台额度是自定义代币（不代表真实人民币），此处仅按百分比显示；模型成本按第一方 API 公开价（USD/百万 Token）估算，与平台额度无关。各窗口约束同一份消费，可用额度取最小剩余。",
    ),
  );
  return lines;
}

/** 供 RPC/非 TUI 模式使用的单行摘要。 */
export function formatQuotaSummary(snapshot: QuotaSnapshot | undefined): string {
  if (!snapshot || snapshot.windows.length === 0) {
    return snapshot?.error ? `USTC 额度不可用: ${snapshot.error}` : "USTC 额度不可用";
  }
  const windows = worstWindowById(snapshot.windows);
  return [
    "USTC 额度",
    ...windows.map(
      (window) =>
        `${window.id}(${window.label}) 已用 ${formatUsedPercent(window)}，剩余 ${formatRemainingPercent(window)}，重置 ${formatTime(window.resetAt, true)}`,
    ),
  ].join("；");
}
