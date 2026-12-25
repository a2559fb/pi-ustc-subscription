/**
 * 中国科大词元计划（USTC TokenWorks）Pi 订阅扩展。
 *
 * - /login ustc：支持“统一身份认证”（浏览器自动回调 / 设备码）自动换取模型网关凭据与模型目录；
 *   也可手动填写模型平台 API Key（回退方案）。
 * - 模型开关：默认全部关闭，用户在 /ustc-models 手动开启的模型才可见并可调用
 *   （配置保存于 ~/.pi/agent/ustc-models.json，见 model-config.ts）。
 * - 模型价格：使用模型厂商第一方 API 公开价目（USD/百万 Token，见 first-party-prices.ts）；
 *   中科大官方目录只用于模型 ID / 显示名 / 上下文等元数据（平台内部计费系数不作为真实货币）。
 * - 额度：通过 /ai/api/v1/usage（统一认证）和 /key/info（API Key）读取中科大返回的用量，
 *   在页脚按百分比显示剩余额度，/ustc-quota 查看详细窗口（不显示重置时间）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type ApiStreamOptions,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createProvider, openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
  buildUstcModels,
  fetchGatewayModels,
  fetchPublicCatalog,
  USTC_API_BASE,
  USTC_PROVIDER_ID,
  type CatalogEntry,
  type GatewayModelInfo,
} from "./catalog.ts";
import { OFFICIAL_CATALOG_SNAPSHOT } from "./catalog-snapshot.ts";
import { firstPartyPriceFor, type QuotaCoefficients } from "./first-party-prices.ts";
import {
  filterModelsByEnabled,
  loadEnabledModelsConfig,
  modelIdEnabled,
  normalizeModelId,
  saveEnabledModelsConfig,
} from "./model-config.ts";
import {
  createUstcOAuth,
  fetchOfficialUsage,
  type UstcOAuthCredential,
} from "./oauth.ts";
import {
  fetchKeyInfo,
  formatQuotaPanel,
  formatQuotaStatus,
  formatQuotaSummary,
  mergeQuotaSnapshot,
  parseQuotaStatusStyle,
  parseUsageDocument,
  type QuotaStatusStyle,
  type KeyInfoParsed,
  type QuotaModelLike,
  type QuotaSnapshot,
  type UsageParsed,
} from "./quota.ts";

const STATUS_KEY = "ustc.quota";
const REFRESH_INTERVAL_MS = 60_000;

type UstcModel = Model<"openai-completions">;

function readStoredUstcOAuth(): UstcOAuthCredential | undefined {
  try {
    const path = join(getAgentDir(), "auth.json");
    const document = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const credential = document[USTC_PROVIDER_ID];
    if (
      credential &&
      typeof credential === "object" &&
      (credential as Record<string, unknown>).type === "oauth" &&
      typeof (credential as Record<string, unknown>).access === "string"
    ) {
      return credential as UstcOAuthCredential;
    }
  } catch {
    /* auth.json 不存在/正在写入/无权限：按未登录处理 */
  }
  return undefined;
}

function credentialModelIds(credential: unknown): Set<string> | undefined {
  if (!credential || typeof credential !== "object") return undefined;
  const ids = (credential as Record<string, unknown>).availableModelIds;
  if (!Array.isArray(ids)) return undefined;
  const strings = ids.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  return strings.length > 0 ? new Set(strings) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 未手动开启的模型在真正发起请求前直接以错误流拒绝，避免旧会话或默认模型绕过筛选。 */
function blockedModelStream(model: UstcModel): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const error: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: `模型 ${model.id} 未开启。请运行 /ustc-models 手动开启后再使用。`,
    timestamp: Date.now(),
  };
  const event = { type: "error" as const, reason: "error" as const, error };
  stream.push(event);
  stream.end(error);
  return stream;
}

/** 与 pi-usage 共用 usage.json 的 display 样式；缺失或损坏时回退到 pi-usage 默认值。 */
function readQuotaStatusStyle(): QuotaStatusStyle {
  try {
    const path = join(getAgentDir(), "usage.json");
    return parseQuotaStatusStyle(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return parseQuotaStatusStyle(undefined);
  }
}

export default function ustcSubscriptionExtension(pi: ExtensionAPI): void {
  // ---------------------------------------------------------------------------
  // 模型目录 / 价格
  // ---------------------------------------------------------------------------
  let lastAuthorizedIds: Set<string> | undefined;
  let quotaStatusStyle: QuotaStatusStyle = readQuotaStatusStyle();
  let currentModels: UstcModel[] = buildUstcModels({
    snapshot: OFFICIAL_CATALOG_SNAPSHOT,
    baseUrl: USTC_API_BASE,
  });
  let quotaCoefficientsById = new Map<string, QuotaCoefficients>();

  function rememberQuotaCoefficients(publicEntries?: CatalogEntry[] | null): void {
    const map = new Map<string, QuotaCoefficients>();
    const put = (entry: CatalogEntry) => {
      if (!entry.litellm_model_name) return;
      map.set(entry.litellm_model_name, {
        input: entry.quota_input,
        output: entry.quota_output,
        cacheRead: entry.quota_cache_read,
        cacheWrite: entry.quota_cache_write,
      });
    };
    for (const entry of OFFICIAL_CATALOG_SNAPSHOT) put(entry);
    for (const entry of publicEntries ?? []) put(entry);
    quotaCoefficientsById = map;
  }
  rememberQuotaCoefficients();

  const oauth = createUstcOAuth();

  const apiKeyAuth = {
    name: "中国科大模型平台 API Key",
    async login(interaction: {
      signal: AbortSignal;
      prompt(prompt: {
        type: "text" | "secret" | "select" | "manual_code";
        message: string;
        placeholder?: string;
      }): Promise<string>;
      notify(event: unknown): void;
    }): Promise<{ type: "api_key"; key: string; availableModelIds?: string[] }> {
      const input = await interaction.prompt({
        type: "secret",
        message: "粘贴中国科大模型平台 API Key（sk-...）：",
        placeholder: "sk-...",
      });
      const key = input.trim();
      if (key === "" || /\s/u.test(key)) throw new Error("API Key 不能为空且不能包含空白字符");
      interaction.signal.throwIfAborted();
      let availableModelIds: string[] | undefined;
      try {
        const result = await fetchGatewayModels(key, USTC_API_BASE, interaction.signal);
        availableModelIds = [...result.ids];
      } catch (error) {
        const message = errorMessage(error);
        if (message.includes("HTTP 401") || message.includes("HTTP 403")) {
          throw new Error("API Key 无效、已过期或已被禁用");
        }
        // 其他情况（例如临时超出额度返回 422、网络波动）仍保存 Key，稍后刷新模型目录。
      }
      return {
        type: "api_key",
        key,
        ...(availableModelIds && availableModelIds.length > 0 ? { availableModelIds } : {}),
      };
    },
    async resolve({
      ctx,
      credential,
      signal,
    }: {
      ctx: { env(name: string): Promise<string | undefined> };
      credential?: { key?: string } | undefined;
      signal: AbortSignal;
    }) {
      signal.throwIfAborted();
      if (credential?.key) {
        return { auth: { apiKey: credential.key }, source: "stored API key" };
      }
      for (const envName of ["USTC_API_KEY", "USTC_LLM_API_KEY"]) {
        const value = await ctx.env(envName);
        signal.throwIfAborted();
        if (value && value.trim() !== "") {
          return { auth: { apiKey: value.trim() }, source: envName };
        }
      }
      return undefined;
    },
  };

  async function fetchCatalogForContext(
    context: {
      credential?: unknown;
      signal: AbortSignal;
      allowNetwork: boolean;
    },
  ): Promise<{ models: UstcModel[]; authorizedIds?: Set<string> }> {
    const signal = context.signal;
    const credential = context.credential as
      | (UstcOAuthCredential & { key?: string })
      | { type?: string; key?: string; availableModelIds?: string[] }
      | undefined;

    let publicEntries: CatalogEntry[] | null = null;
    let publicError: unknown;
    try {
      publicEntries = await fetchPublicCatalog(signal);
    } catch (error) {
      publicError = error;
    }

    let gatewayModels: GatewayModelInfo[] | null = null;
    let gatewayIds: Set<string> | undefined;
    let gatewayError: unknown;
    try {
      if (credential && credential.type === "oauth") {
        const gateway = await oauth.resolveGateway(credential as UstcOAuthCredential, signal);
        const result = await fetchGatewayModels(gateway.apiKey, gateway.baseUrl, signal);
        gatewayModels = result.models;
        gatewayIds = result.ids;
      } else if (credential && typeof credential.key === "string" && credential.key.trim() !== "") {
        const result = await fetchGatewayModels(credential.key.trim(), USTC_API_BASE, signal);
        gatewayModels = result.models;
        gatewayIds = result.ids;
      }
    } catch (error) {
      gatewayError = error;
    }

    if (!publicEntries && !gatewayModels) {
      throw new Error(
        `刷新中国科大模型目录失败：${errorMessage(publicError ?? gatewayError ?? "未知错误")}`,
      );
    }

    rememberQuotaCoefficients(publicEntries);

    const credentialIds = credentialModelIds(credential);
    const authorizedIds = gatewayIds ?? credentialIds ?? lastAuthorizedIds;
    const nextModels = buildUstcModels({
      snapshot: OFFICIAL_CATALOG_SNAPSHOT,
      publicEntries,
      gatewayModels,
      authorizedIds: authorizedIds && authorizedIds.size > 0 ? authorizedIds : lastAuthorizedIds,
      baseUrl: USTC_API_BASE,
    });
    return { models: nextModels, authorizedIds };
  }

  function enabledModelIds(): Set<string> {
    return loadEnabledModelsConfig(getAgentDir()).enabledIds;
  }

  function modelEnabledForCall(modelId: string): boolean {
    return modelIdEnabled(enabledModelIds(), modelId);
  }

  function filterModels(models: readonly UstcModel[], credential: unknown): readonly UstcModel[] {
    const enabled = enabledModelIds();
    // 默认全部关闭：未手动开启任何模型时不暴露任何科大模型。
    if (enabled.size === 0) return [];
    const ids = credentialModelIds(credential) ?? lastAuthorizedIds;
    let authorizedCandidates: readonly UstcModel[] = models;
    if (ids && ids.size > 0) {
      const filtered = models.filter((model) => ids.has(model.id));
      authorizedCandidates = filtered.length > 0 ? filtered : models;
    }
    return filterModelsByEnabled(authorizedCandidates, enabled);
  }

  const coreProvider = createProvider({
    id: USTC_PROVIDER_ID,
    name: "中国科大词元计划",
    baseUrl: USTC_API_BASE,
    auth: {
      oauth,
      apiKey: apiKeyAuth as never,
    },
    models: currentModels,
    filterModels,
    api: openAICompletionsApi(),
  });

  // 自定义 refreshModels：只更新内存中的目录/第一方价格，不把模型价格持久化到 models-store，
  // 这样价格表升级或切换第一方价目后不会恢复旧缓存价格（旧版曾把平台自定义代币系数当价格持久化）。
  const provider = {
    ...coreProvider,
    getModels: () => currentModels,
    getAllModels: () => currentModels,
    filterModels: (models: readonly UstcModel[], credential: unknown) => filterModels(models, credential),
    stream: (model: UstcModel, context: TranscriptContext, options?: ApiStreamOptions<"openai-completions">) => {
      if (!modelEnabledForCall(model.id)) return blockedModelStream(model);
      return coreProvider.stream(model, context, options);
    },
    streamSimple: (model: UstcModel, context: TranscriptContext, options?: SimpleStreamOptions) => {
      if (!modelEnabledForCall(model.id)) return blockedModelStream(model);
      return coreProvider.streamSimple(model, context, options);
    },
    refreshModels: async (context: {
      credential?: unknown;
      signal: AbortSignal;
      allowNetwork: boolean;
      publish(publication: { update?: () => void; persist?: unknown }): Promise<boolean>;
    }) => {
      if (!context.allowNetwork || context.signal.aborted) return;
      const { models: nextModels, authorizedIds } = await fetchCatalogForContext(context);
      if (context.signal.aborted) return;
      await context.publish({
        update: () => {
          currentModels = nextModels;
          if (authorizedIds && authorizedIds.size > 0) lastAuthorizedIds = authorizedIds;
        },
      });
    },
  };

  pi.registerProvider(provider);

  // ---------------------------------------------------------------------------
  // 额度查询与页脚 / 命令
  // ---------------------------------------------------------------------------
  let statusCtx: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let snapshot: QuotaSnapshot | undefined;
  let lastQuotaError: string | undefined;
  let pendingQuota: Promise<void> | undefined;

  interface QuotaAuth {
    apiKey?: string;
    baseUrl: string;
    oauthCredential?: UstcOAuthCredential;
    authError?: unknown;
  }

  async function resolveQuotaAuth(ctx: ExtensionContext): Promise<QuotaAuth> {
    let resolvedApiKey: string | undefined;
    let resolvedBaseUrl = USTC_API_BASE;
    let authError: unknown;
    try {
      const auth = await ctx.modelRegistry.getProviderAuth(USTC_PROVIDER_ID);
      if (auth?.auth.apiKey) resolvedApiKey = auth.auth.apiKey;
      if (auth?.auth.baseUrl) resolvedBaseUrl = auth.auth.baseUrl;
    } catch (error) {
      authError = error;
    }
    // getProviderAuth 会在 OAuth 过期前 5 分钟刷新并持久化，随后重新读取最新凭据。
    const oauthCredential = readStoredUstcOAuth();
    if (!resolvedApiKey && oauthCredential?.gatewayApiKey) {
      resolvedApiKey = oauthCredential.gatewayApiKey;
      resolvedBaseUrl = oauthCredential.gatewayBaseUrl ?? resolvedBaseUrl;
    }
    if (!resolvedApiKey) {
      const envKey = process.env.USTC_API_KEY || process.env.USTC_LLM_API_KEY;
      if (envKey && envKey.trim() !== "") resolvedApiKey = envKey.trim();
    }
    return { apiKey: resolvedApiKey, baseUrl: resolvedBaseUrl, oauthCredential, authError };
  }

  function updateStatus(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    const activeProvider = ctx.model?.provider;
    if (activeProvider !== USTC_PROVIDER_ID) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    if (snapshot) {
      ctx.ui.setStatus(STATUS_KEY, formatQuotaStatus(snapshot, ctx.ui.theme, quotaStatusStyle));
      return;
    }
    if (lastQuotaError) {
      ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("warning", "USTC 额度获取失败"));
      return;
    }
    ctx.ui.setStatus(STATUS_KEY, undefined);
  }

  async function doRefreshQuota(ctx: ExtensionContext): Promise<void> {
    const auth = await resolveQuotaAuth(ctx);
    if (!auth.apiKey && !auth.oauthCredential?.access) {
      throw new Error(
        auth.authError
          ? `无法解析科大凭据：${errorMessage(auth.authError)}`
          : "尚未登录中国科大词元计划。请运行 /login ustc（统一身份认证或 API Key）。",
      );
    }
    const [keyInfoResult, usageResult] = await Promise.allSettled([
      auth.apiKey
        ? fetchKeyInfo(auth.apiKey, auth.baseUrl)
        : Promise.reject(new Error("没有可用的网关 API Key")),
      auth.oauthCredential?.access
        ? fetchOfficialUsage(auth.oauthCredential.access)
        : Promise.reject(new Error("没有统一认证 access token")),
    ]);

    const keyInfo: KeyInfoParsed | null =
      keyInfoResult.status === "fulfilled" ? keyInfoResult.value : null;
    const usageDoc: unknown = usageResult.status === "fulfilled" ? usageResult.value : null;
    const usage: UsageParsed | null = usageDoc ? parseUsageDocument(usageDoc) : null;

    const keyError = keyInfoResult.status === "rejected" ? errorMessage(keyInfoResult.reason) : null;
    const usageError = usageResult.status === "rejected" ? errorMessage(usageResult.reason) : null;

    if (!keyInfo && !usage) {
      throw new Error(
        [keyError, usageError].filter((message): message is string => Boolean(message)).join("；") ||
          "额度接口不可用",
      );
    }

    const merged = mergeQuotaSnapshot({
      mode: auth.oauthCredential ? "oauth" : "apikey",
      keyInfo,
      usage,
      fetchedAt: Date.now(),
      accountLabel: auth.oauthCredential?.label ?? keyInfo?.alias ?? null,
    });
    if (merged.windows.length === 0) {
      const details = [keyError, usageError].filter(Boolean).join("；");
      throw new Error(details || "上游没有返回可用的额度窗口（可能快照未就绪或接口字段变化）");
    }
    snapshot = merged;
    lastQuotaError = undefined;
  }

  async function refreshQuota(ctx: ExtensionContext, force = false): Promise<void> {
    if (pendingQuota && !force) return pendingQuota;
    let run: Promise<void>;
    run = doRefreshQuota(ctx)
      .catch((error) => {
        const message = errorMessage(error);
        lastQuotaError = message;
        if (snapshot) {
          snapshot = { ...snapshot, stale: true, error: message };
        }
      })
      .finally(() => {
        if (pendingQuota === run) pendingQuota = undefined;
        if (statusCtx === ctx) {
          try {
            updateStatus(ctx);
          } catch {
            /* ctx 在会话结束时可能已失效 */
          }
        }
      });
    pendingQuota = run;
    return run;
  }

  pi.on("session_start", (_event, ctx) => {
    statusCtx = ctx;
    quotaStatusStyle = readQuotaStatusStyle();
    updateStatus(ctx);
    const modelConfig = loadEnabledModelsConfig(getAgentDir());
    if (modelConfig.error) {
      if (ctx.hasUI) ctx.ui.notify(modelConfig.error, "warning");
    } else if (modelConfig.enabledIds.size === 0 && ctx.hasUI) {
      ctx.ui.notify("中国科大模型默认全部关闭：运行 /ustc-models 手动开启要使用的模型。", "warning");
    }
    if (!ctx.hasUI) return;
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (!statusCtx) return;
      if (statusCtx.model?.provider !== USTC_PROVIDER_ID) return;
      void refreshQuota(statusCtx);
    }, REFRESH_INTERVAL_MS);
    timer.unref?.();
    if (ctx.model?.provider === USTC_PROVIDER_ID) {
      void refreshQuota(ctx);
    }
  });

  pi.on("model_select", (_event, ctx) => {
    statusCtx = ctx;
    updateStatus(ctx);
    if (ctx.hasUI && ctx.model?.provider === USTC_PROVIDER_ID) {
      void refreshQuota(ctx, true);
    } else if (!ctx.hasUI && ctx.model?.provider !== USTC_PROVIDER_ID) {
      pendingQuota = undefined;
    }
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!ctx.hasUI) return;
    if (ctx.model?.provider !== USTC_PROVIDER_ID) return;
    statusCtx = ctx;
    void refreshQuota(ctx);
  });

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    statusCtx = undefined;
    pendingQuota = undefined;
    snapshot = undefined;
    lastQuotaError = undefined;
  });

  function plainModel(model: Model<"openai-completions"> | undefined): QuotaModelLike | undefined {
    if (!model) return undefined;
    const price = firstPartyPriceFor(model.id, model.name, quotaCoefficientsById.get(model.id));
    return {
      id: model.id,
      name: model.name,
      cost: {
        input: price.input,
        output: price.output,
        cacheRead: price.cacheRead,
        cacheWrite: price.cacheWrite,
      },
      priceReference: price.reference,
      priceEstimated: price.estimated === true,
    };
  }

  interface ModelChoice {
    id: string;
    name: string;
    available: boolean;
  }

  function modelChoices(): ModelChoice[] {
    const seen = new Set<string>();
    const choices: ModelChoice[] = [];
    for (const model of currentModels) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      choices.push({ id: model.id, name: model.name, available: true });
    }
    const { enabledIds } = loadEnabledModelsConfig(getAgentDir());
    for (const id of [...enabledIds].sort((a, b) => a.localeCompare(b))) {
      if (seen.has(id)) continue;
      seen.add(id);
      choices.push({ id, name: "", available: false });
    }
    return choices;
  }

  function modelStatusSummary(enabledIds: ReadonlySet<string>, choices: readonly ModelChoice[]): string {
    const enabled = choices.filter((choice) => modelIdEnabled(enabledIds, choice.id)).map((choice) => choice.id);
    if (enabled.length === 0) {
      return "当前未开启任何中国科大模型（默认全部关闭）。使用 /ustc-models 手动开启。";
    }
    return `已开启 ${enabled.length} 个中国科大模型：${enabled.join("、")}`;
  }

  function formatModelChoiceLines(enabledIds: ReadonlySet<string>, choices: readonly ModelChoice[]): string[] {
    const enabledCount = choices.filter((choice) => modelIdEnabled(enabledIds, choice.id)).length;
    const lines = [
      `中国科大模型（已开启 ${enabledCount}/${choices.length}，默认全部关闭）`,
      ...choices.map((choice) => {
        const marker = modelIdEnabled(enabledIds, choice.id) ? "✓" : "○";
        const name = choice.name && choice.name !== choice.id ? ` (${choice.name})` : "";
        const unavailable = choice.available ? "" : " [当前不可用]";
        return `${marker} ${choice.id}${name}${unavailable}`;
      }),
    ];
    if (choices.length === 0) lines.push("（没有可选择的模型）");
    lines.push("用法：/ustc-models（交互选择）| /ustc-models enable <id...> | disable <id...> | reset");
    return lines;
  }

  async function applyEnabledModelIds(
    ctx: ExtensionContext,
    ids: Iterable<string>,
  ): Promise<{ path: string; warning?: string }> {
    const path = saveEnabledModelsConfig(getAgentDir(), ids);
    let warning: string | undefined;
    try {
      await ctx.modelRegistry.refresh({ providers: [USTC_PROVIDER_ID], allowNetwork: false });
    } catch (error) {
      warning = `刷新模型列表失败：${errorMessage(error)}`;
    }
    return { path, ...(warning ? { warning } : {}) };
  }

  pi.registerCommand("ustc-models", {
    description: "选择允许调用的中国科大模型（默认全部关闭，仅手动开启的模型可用）",
    handler: async (args, ctx: ExtensionCommandContext) => {
      if (ctx.mode === "json") {
        process.stderr.write("pi-ustc-subscription: /ustc-models is not supported in JSON mode.\n");
        return;
      }
      const respond = (message: string, level: "info" | "error" = "info") => {
        if (ctx.mode === "print") {
          const stream = level === "error" ? process.stderr : process.stdout;
          stream.write(`${message}\n`);
        } else {
          ctx.ui.notify(message, level);
        }
      };

      const tokens = args.trim().split(/\s+/u).filter(Boolean);
      const action = tokens[0]?.toLowerCase();

      if (!action || action === "list" || action === "status") {
        const choices = modelChoices();
        const config = loadEnabledModelsConfig(getAgentDir());
        if (!action && ctx.mode === "tui") {
          if (choices.length === 0) {
            respond("没有可选择的模型。", "error");
            return;
          }
          if (config.error) respond(config.error, "error");
          const enabled = new Set(config.enabledIds);
          const result = await ctx.ui.custom<string[] | null>((tui, theme, keybindings, done) => {
            let cursor = 0;
            const maxVisible = 10;
            return {
              render(width: number): string[] {
                const lines: string[] = [];
                lines.push(theme.fg("accent", `选择可用的中国科大模型（默认全部关闭，已开启 ${enabled.size}/${choices.length}）`));
                lines.push("");
                const start = Math.max(0, Math.min(cursor - Math.floor(maxVisible / 2), choices.length - maxVisible));
                const end = Math.min(start + maxVisible, choices.length);
                for (let i = start; i < end; i++) {
                  const choice = choices[i]!;
                  const selected = i === cursor;
                  const checked = modelIdEnabled(enabled, choice.id);
                  const marker = checked ? theme.fg("success", "[✓]") : theme.fg("dim", "[ ]");
                  const prefix = selected ? theme.fg("accent", "→ ") : "  ";
                  const idText = selected ? theme.fg("accent", choice.id) : choice.id;
                  const name = choice.name && choice.name !== choice.id ? theme.fg("muted", ` (${choice.name})`) : "";
                  const unavailable = choice.available ? "" : theme.fg("warning", " [当前不可用]");
                  lines.push(`${prefix}${marker} ${idText}${name}${unavailable}`);
                }
                if (start > 0 || end < choices.length) {
                  lines.push(theme.fg("muted", `  (${cursor + 1}/${choices.length})`));
                }
                lines.push("");
                lines.push(theme.fg("dim", "space 切换 · ↑↓ 移动 · enter 保存 · esc 取消"));
                return lines.map((line) => truncateToWidth(line, width, "…"));
              },
              handleInput(data: string) {
                if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
                  done(null);
                  return;
                }
                if (keybindings.matches(data, "tui.select.up") || data === "k") {
                  cursor = (cursor - 1 + choices.length) % choices.length;
                  tui.requestRender();
                  return;
                }
                if (keybindings.matches(data, "tui.select.down") || data === "j") {
                  cursor = (cursor + 1) % choices.length;
                  tui.requestRender();
                  return;
                }
                if (data === " ") {
                  const id = normalizeModelId(choices[cursor]!.id);
                  if (id) {
                    if (enabled.has(id)) enabled.delete(id);
                    else enabled.add(id);
                  }
                  tui.requestRender();
                  return;
                }
                if (keybindings.matches(data, "tui.select.confirm")) {
                  done([...enabled]);
                }
              },
              invalidate() {},
            };
          });
          if (result === null) return;
          const applied = await applyEnabledModelIds(ctx, result);
          const next = loadEnabledModelsConfig(getAgentDir()).enabledIds;
          let message = `${modelStatusSummary(next, modelChoices())}（已保存到 ${applied.path}）`;
          if (applied.warning) message += `\n${applied.warning}`;
          if (
            ctx.model?.provider === USTC_PROVIDER_ID &&
            ctx.model.id &&
            !modelIdEnabled(next, ctx.model.id)
          ) {
            message += `\n当前选中的模型 ${ctx.model.id} 已关闭，后续调用会被阻止；请用 /model 选择已开启的模型。`;
          }
          respond(message);
          return;
        }
        if (ctx.mode === "print") {
          if (config.error) process.stderr.write(`${config.error}\n`);
          process.stdout.write(`${formatModelChoiceLines(config.enabledIds, choices).join("\n")}\n`);
          return;
        }
        if (config.error) respond(config.error, "error");
        respond(modelStatusSummary(config.enabledIds, choices));
        return;
      }

      const config = loadEnabledModelsConfig(getAgentDir());
      const next = new Set(config.enabledIds);
      if (action === "enable" || action === "on" || action === "add") {
        const requested = tokens
          .slice(1)
          .map(normalizeModelId)
          .filter((id): id is string => id !== null);
        if (requested.length === 0) {
          respond("用法：/ustc-models enable <模型 ID...>", "error");
          return;
        }
        const choices = modelChoices();
        const known = new Set(choices.map((choice) => choice.id));
        const unknown = requested.filter((id) => !known.has(id));
        if (unknown.length > 0) {
          respond(`未知模型：${unknown.join("、")}。可用模型：${[...known].join("、")}`, "error");
          return;
        }
        for (const id of requested) next.add(id);
      } else if (action === "disable" || action === "off" || action === "remove") {
        const requested = tokens
          .slice(1)
          .map(normalizeModelId)
          .filter((id): id is string => id !== null);
        if (requested.length === 0) {
          respond("用法：/ustc-models disable <模型 ID...>", "error");
          return;
        }
        for (const id of requested) next.delete(id);
      } else if (action === "reset" || action === "clear" || action === "none") {
        next.clear();
      } else {
        respond(
          `未知参数：${action}。用法：/ustc-models [list | enable <id...> | disable <id...> | reset]`,
          "error",
        );
        return;
      }

      const applied = await applyEnabledModelIds(ctx, next);
      const saved = loadEnabledModelsConfig(getAgentDir()).enabledIds;
      let message = `${modelStatusSummary(saved, modelChoices())}（已保存到 ${applied.path}）`;
      if (applied.warning) message += `\n${applied.warning}`;
      respond(message);
    },
  });

  pi.registerCommand("ustc-quota", {
    description: "查询中国科大词元计划额度与当前模型参考价（仅显示用量百分比）",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      if (ctx.mode === "json") {
        process.stderr.write("pi-ustc-subscription: /ustc-quota is not supported in JSON mode.\n");
        return;
      }
      statusCtx = ctx;
      await refreshQuota(ctx, true);
      if (!snapshot || snapshot.windows.length === 0) {
        const message = lastQuotaError ?? "未能获取中国科大词元额度";
        if (ctx.mode === "print") process.stderr.write(`${message}\n`);
        else ctx.ui.notify(message, "error");
        return;
      }
      const activeModel = ctx.model?.provider === USTC_PROVIDER_ID ? ctx.model : undefined;
      const quotaModel = plainModel(activeModel);

      if (ctx.mode === "tui") {
        await ctx.ui.custom<void>(
          (tui, theme, keybindings, done) => {
            const shortcut = (keys: string, action: string) => theme.fg("dim", keys) + theme.fg("muted", ` ${action}`);
            const makeHint = () => [shortcut("r", "refresh"), shortcut("escape", "close")].join(theme.fg("muted", " · "));
            let lines = formatQuotaPanel(snapshot!, quotaModel, { theme });
            let hint = makeHint();
            let busy = false;
            const setLines = () => {
              lines = formatQuotaPanel(snapshot!, quotaModel, { theme });
              hint = makeHint();
            };
            return {
              render(width: number): string[] {
                const visibleHint = truncateToWidth(hint, width, "");
                return [...lines, "", visibleHint].map((line) => truncateToWidth(line, width, "…"));
              },
              handleInput(data: string) {
                if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
                  done();
                  return;
                }
                if (data === "r" && !busy) {
                  busy = true;
                  hint = theme.fg("dim", "正在刷新额度…");
                  tui.requestRender();
                  void refreshQuota(ctx, true).then(() => {
                    busy = false;
                    if (snapshot && snapshot.windows.length > 0) {
                      setLines();
                    } else {
                      lines = [theme.fg("error", lastQuotaError ?? "未能获取额度")];
                      hint = makeHint();
                    }
                    tui.requestRender();
                  });
                }
              },
              invalidate() {},
            };
          },
        );
        return;
      }

      if (ctx.mode === "print") {
        process.stdout.write(`${formatQuotaPanel(snapshot, quotaModel).join("\n")}\n`);
        return;
      }
      ctx.ui.notify(formatQuotaSummary(snapshot), "info");
    },
  });
}
