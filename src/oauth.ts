/**
 * 中国科大统一身份认证（OIDC）→ 词元计划模型网关凭据 + 官方用量接口。
 *
 * 流程（与 TokenWorks 客户端一致）：
 *   1. 浏览器 OAuth 授权码 + PKCE（本机 127.0.0.1 随机端口回调），或设备码登录；
 *   2. POST https://id.ustc.edu.cn/oidc/token 换取 access/refresh/id_token；
 *   3. 校验 RS256 ID Token（iss/aud/exp/nonce/at_hash）并读取 userinfo；
 *   4. GET https://id.ustc.edu.cn/ai/api/v1/bootstrap 取得模型网关地址、API Key 和模型目录；
 *   5. 模型调用使用 gateway API Key；官方用量接口使用 OAuth access token：
 *        GET https://id.ustc.edu.cn/ai/api/v1/usage
 *
 * 该流程只把密码/通行密钥/MFA 留在学校官方认证页面，扩展不接触用户密码。
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import type { GatewayModelInfo, GatewayModelsResult } from "./catalog.ts";

export const USTC_CLIENT_ID = "tokenworks";
export const USTC_OIDC_SCOPE = "openid profile email offline_access";
const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_ID_BASE = "https://id.ustc.edu.cn";
/** Pi 在 expires 前 5 分钟触发 refresh；把刷新推迟到 bootstrap recheck 时刻。 */
const PI_OAUTH_REFRESH_EARLY_MS = 5 * 60 * 1000;

export interface UstcOAuthCredential extends OAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  /** Pi 在到期前 5 分钟触发 refresh；这里取 access 与 gateway 配置的最早过期时间。 */
  expires: number;
  accessExpiresAt?: number;
  subject?: string;
  label?: string;
  email?: string;
  gatewayApiKey?: string;
  gatewayBaseUrl?: string;
  gatewayExpiresAt?: number | null;
  availableModelIds?: string[];
  authorization?: "browser" | "device";
}

export interface UstcOAuthOptions {
  idBase?: string;
  fetchImpl?: typeof fetch;
  /** 测试用 URL 信任策略；默认只信任 https://*.ustc.edu.cn。 */
  trustUrl?: (url: URL) => boolean;
  /** 测试用：覆盖设备码轮询最小间隔（秒）。 */
  devicePollIntervalSeconds?: number;
}

interface DiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
  device_authorization_endpoint?: string;
  authorization_response_iss_parameter_supported?: boolean;
}

interface TokenResponse {
  access: string;
  refresh: string;
  idToken?: string;
  expiresIn: number;
}

export interface BootstrapGateway {
  baseUrl: string;
  apiKey: string;
  models: GatewayModelInfo[];
  expiresAt: number | null;
  refreshAt: number;
}

interface CallbackParams {
  code: string;
}

interface CallbackServer {
  redirectUri: string;
  wait(): Promise<CallbackParams | undefined>;
  cancel(): void;
  close(): void;
}

function isSchoolHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "ustc.edu.cn" || lower.endsWith(".ustc.edu.cn");
}

export function defaultTrustUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    isSchoolHost(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    (url.port === "" || url.port === "443")
  );
}

function hasCrlf(value: string): boolean {
  return value.includes("\r") || value.includes("\n");
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Login cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Login cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function errorDetail(document: unknown, fallbackText: string): string {
  if (document && typeof document === "object") {
    const record = document as Record<string, unknown>;
    for (const key of ["error_description", "detail", "message", "error"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return fallbackText.slice(0, 200);
}

async function fetchJsonWithMeta(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMs = 15_000,
): Promise<{ status: number; ok: boolean; document: unknown; text: string }> {
  const response = await fetchImpl(url, { ...init, signal: timeoutSignal(signal, timeoutMs) });
  const text = await response.text();
  if (text.length > 2 << 20) throw new Error("上游响应超过大小上限");
  return { status: response.status, ok: response.ok, document: parseJsonSafe(text), text };
}

function normalizeIdBase(idBase: string | undefined): string {
  const base = (idBase || DEFAULT_ID_BASE).replace(/\/+$/u, "");
  return base;
}

function parseDiscovery(
  document: unknown,
  idBase: string,
  trustUrl: (url: URL) => boolean,
): DiscoveryDocument {
  if (!document || typeof document !== "object") throw new Error("学校 OIDC 配置格式无效");
  const record = document as Record<string, unknown>;
  const issuer = record.issuer;
  if (typeof issuer !== "string" || issuer !== `${idBase}/oidc`) {
    throw new Error("学校 OIDC issuer 不匹配");
  }
  const endpoint = (name: string, required = true): string | undefined => {
    const value = record[name];
    if (typeof value !== "string" || value.trim() === "") {
      if (required) throw new Error(`学校 OIDC 配置缺少 ${name}`);
      return undefined;
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`学校 OIDC 配置的 ${name} 无效`);
    }
    if (!trustUrl(parsed)) throw new Error(`学校 OIDC 配置的 ${name} 不在信任范围内`);
    return parsed.href;
  };
  const discovery: DiscoveryDocument = {
    issuer,
    authorization_endpoint: endpoint("authorization_endpoint")!,
    token_endpoint: endpoint("token_endpoint")!,
    userinfo_endpoint: endpoint("userinfo_endpoint")!,
    jwks_uri: endpoint("jwks_uri")!,
    device_authorization_endpoint: endpoint("device_authorization_endpoint", false),
    authorization_response_iss_parameter_supported:
      record.authorization_response_iss_parameter_supported === true,
  };
  return discovery;
}

async function loadDiscovery(
  idBase: string,
  fetchImpl: typeof fetch,
  trustUrl: (url: URL) => boolean,
  signal?: AbortSignal,
): Promise<DiscoveryDocument> {
  const url = `${idBase}/oidc/.well-known/openid-configuration`;
  const result = await fetchJsonWithMeta(
    url,
    { headers: { accept: "application/json", "user-agent": "pi-ustc-subscription/0.1" } },
    fetchImpl,
    signal,
  );
  if (!result.ok) throw new Error(`读取学校 OIDC 配置失败 (HTTP ${result.status})`);
  return parseDiscovery(result.document, idBase, trustUrl);
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function htmlPage(title: string, message: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui,sans-serif;padding:2rem;line-height:1.6"><h2>${title}</h2><p>${message}</p></body></html>`;
}

function sendHtml(response: ServerResponse, status: number, title: string, message: string): void {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  response.end(htmlPage(title, message));
}

function validateCallbackUrl(
  url: URL,
  expected: { state: string; issuer: string; requireIss: boolean },
): CallbackParams {
  const stateValues = url.searchParams.getAll("state");
  if (stateValues.length !== 1 || !safeEqual(stateValues[0]!, expected.state)) {
    throw new Error("OAuth state 校验失败");
  }
  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description") || error;
    throw new Error(`学校授权被拒绝：${description}`);
  }
  const issValues = url.searchParams.getAll("iss");
  if (expected.requireIss) {
    if (issValues.length !== 1 || issValues[0] !== expected.issuer) {
      throw new Error("OAuth iss 校验失败");
    }
  } else if (issValues.length > 0 && (issValues.length !== 1 || issValues[0] !== expected.issuer)) {
    throw new Error("OAuth iss 校验失败");
  }
  const codeValues = url.searchParams.getAll("code");
  if (codeValues.length !== 1 || codeValues[0] === "") {
    throw new Error("学校回调缺少授权码");
  }
  return { code: codeValues[0]! };
}

export function parseManualCallbackInput(
  rawInput: string,
  expected: { redirectUri: string; state: string; issuer: string; requireIss: boolean },
): CallbackParams {
  const input = rawInput.trim();
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("请粘贴完整的回调链接（浏览器地址栏中以 http://127.0.0.1: 开头的链接）");
  }
  let expectedUrl: URL;
  try {
    expectedUrl = new URL(expected.redirectUri);
  } catch {
    throw new Error("回调地址无效");
  }
  if (
    url.protocol !== expectedUrl.protocol ||
    url.host !== expectedUrl.host ||
    url.pathname !== expectedUrl.pathname ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`回调链接必须匹配本次登录地址 ${expected.redirectUri}`);
  }
  return validateCallbackUrl(url, expected);
}

async function startCallbackServer(
  expected: { state: string; issuer: string; requireIss: boolean },
  signal: AbortSignal | undefined,
): Promise<CallbackServer> {
  const host = "127.0.0.1";
  let resolveWait!: (value: CallbackParams | undefined) => void;
  let rejectWait!: (reason: Error) => void;
  const result = new Promise<CallbackParams | undefined>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  result.catch(() => {}); // 取消/失败由 wait() 调用方处理
  let settled = false;
  let server: ReturnType<typeof createServer>;
  let redirectUri = "";

  const finish = (action: { params?: CallbackParams; error?: Error; cancel?: boolean }) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    if (action.error) rejectWait(action.error);
    else resolveWait(action.cancel ? undefined : action.params);
    try {
      server.close();
      if (action.params) server.closeIdleConnections?.();
      else server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
  };

  const onAbort = () => finish({ error: new Error("Login cancelled") });

  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const expectedHost = `${host}:${port}`;
    const requestUrl = new URL(request.url ?? "/", `http://${expectedHost}`);
    if (
      request.method !== "GET" ||
      requestUrl.pathname !== "/oauth/callback" ||
      request.headers.host !== expectedHost
    ) {
      sendHtml(response, 404, "Not found", "无效的回调请求。");
      return;
    }
    try {
      // 先校验 state，防止任意网页触发回调；无效请求不消耗本次登录。
      const stateValues = requestUrl.searchParams.getAll("state");
      if (stateValues.length !== 1 || !safeEqual(stateValues[0]!, expected.state)) {
        sendHtml(response, 400, "登录失败", "OAuth state 校验失败，请返回 Pi 重试。");
        return;
      }
      const params = validateCallbackUrl(requestUrl, expected);
      sendHtml(response, 200, "登录成功", "科大账号登录成功，可以关闭此页面并返回 Pi。");
      finish({ params });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendHtml(response, 400, "登录失败", `${message}，请返回 Pi 重试。`);
      // 如果学校明确返回了错误，则结束本次登录；否则保留服务等待有效回调。
      if (!message.includes("state") && !message.includes("缺少授权码") && !message.includes("iss")) {
        finish({ error: error instanceof Error ? error : new Error(message) });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("无法监听本机登录回调端口");
  }
  redirectUri = `http://${host}:${address.port}/oauth/callback`;
  server.on("error", (error) => finish({ error: error instanceof Error ? error : new Error(String(error)) }));
  if (signal?.aborted) {
    finish({ error: new Error("Login cancelled") });
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }

  return {
    redirectUri,
    wait: () => result,
    cancel: () => finish({ cancel: true }),
    close: () => {
      if (!settled) finish({ error: new Error("Login cancelled") });
      else {
        try {
          server.close();
          server.closeAllConnections?.();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

function parseTokenResponse(document: unknown, requireRefresh: boolean): TokenResponse {
  if (!document || typeof document !== "object") throw new Error("学校令牌响应格式无效");
  const record = document as Record<string, unknown>;
  const access = record.access_token;
  const refresh = record.refresh_token;
  const idToken = record.id_token;
  const tokenType = record.token_type;
  const expiresIn = record.expires_in;
  if (
    typeof access !== "string" ||
    access === "" ||
    hasCrlf(access) ||
    (requireRefresh && (typeof refresh !== "string" || refresh === "" || hasCrlf(refresh))) ||
    (tokenType !== undefined && String(tokenType).toLowerCase() !== "bearer") ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > 365 * 86400
  ) {
    throw new Error("学校返回的令牌格式无效");
  }
  return {
    access,
    refresh: typeof refresh === "string" ? refresh : "",
    idToken: typeof idToken === "string" && idToken !== "" ? idToken : undefined,
    expiresIn,
  };
}

async function requestToken(
  endpoint: string,
  values: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  requireRefresh: boolean,
): Promise<TokenResponse> {
  const result = await fetchJsonWithMeta(
    endpoint,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        "user-agent": "pi-ustc-subscription/0.1",
      },
      body: new URLSearchParams(values).toString(),
    },
    fetchImpl,
    signal,
    25_000,
  );
  if (!result.ok) {
    const detail = errorDetail(result.document, result.text);
    const errorCode =
      result.document && typeof result.document === "object"
        ? (result.document as Record<string, unknown>).error
        : undefined;
    if (errorCode === "invalid_grant") {
      throw new Error("科大登录已失效或过期，请重新运行 /login ustc");
    }
    throw new Error(`学校令牌请求被拒绝 (HTTP ${result.status})${detail ? `: ${detail}` : ""}`);
  }
  return parseTokenResponse(result.document, requireRefresh);
}

interface JwksDocument {
  keys?: unknown;
}

export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  azp?: string;
  nonce?: string;
  exp: number;
  iat: number;
  nbf?: number;
  at_hash?: string;
  name?: string;
}

function decodeJwtPart(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

async function verifyIdToken(options: {
  idToken: string | undefined;
  discovery: DiscoveryDocument;
  nonce?: string;
  accessToken: string;
  expectedSubject?: string;
  /** 设备码授权没有 nonce 绑定，但要求 token 签发时间不早于本次登录开始时间。 */
  notBeforeIssuedAt?: number;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  jwksCache: Map<string, { keys: unknown[]; expiresAt: number }>;
}): Promise<IdTokenClaims> {
  const invalid = () => new Error("OIDC ID Token 校验失败");
  if (!options.idToken) throw invalid();
  const parts = options.idToken.split(".");
  if (parts.length !== 3) throw invalid();
  const header = decodeJwtPart(parts[0]!);
  const payload = decodeJwtPart(parts[1]!);
  if (!header || typeof header !== "object" || !payload || typeof payload !== "object") throw invalid();
  const headerRecord = header as Record<string, unknown>;
  if (
    headerRecord.alg !== "RS256" ||
    typeof headerRecord.kid !== "string" ||
    headerRecord.kid === "" ||
    (Array.isArray(headerRecord.crit) && headerRecord.crit.length > 0)
  ) {
    throw invalid();
  }
  const kid = headerRecord.kid;

  let keysEntry = options.jwksCache.get(options.discovery.jwks_uri);
  if (!keysEntry || Date.now() >= keysEntry.expiresAt) {
    const result = await fetchJsonWithMeta(
      options.discovery.jwks_uri,
      { headers: { accept: "application/json", "user-agent": "pi-ustc-subscription/0.1" } },
      options.fetchImpl,
      options.signal,
    );
    if (!result.ok) throw new Error(`读取学校 JWKS 失败 (HTTP ${result.status})`);
    const document = result.document as JwksDocument | null;
    const keys = Array.isArray(document?.keys) ? document!.keys : [];
    keysEntry = { keys, expiresAt: Date.now() + 5 * 60 * 1000 };
    options.jwksCache.set(options.discovery.jwks_uri, keysEntry);
  }

  const signature = Buffer.from(parts[2]!, "base64url");
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  let verified = false;
  for (const rawKey of keysEntry.keys) {
    if (!rawKey || typeof rawKey !== "object") continue;
    const key = rawKey as Record<string, unknown>;
    if (key.kty !== "RSA" || key.kid !== kid) continue;
    if (key.use !== undefined && key.use !== "sig") continue;
    if (key.alg !== undefined && key.alg !== "RS256") continue;
    if (typeof key.n !== "string" || typeof key.e !== "string") continue;
    try {
      const publicKey = createPublicKey({
        key: { kty: "RSA", n: key.n, e: key.e },
        format: "jwk",
      });
      const modulusLength = (publicKey as { asymmetricKeyDetails?: { modulusLength?: number } })
        .asymmetricKeyDetails?.modulusLength;
      if (modulusLength !== undefined && modulusLength < 2048) continue;
      if (verifySignature("sha256", signingInput, publicKey, signature)) {
        verified = true;
        break;
      }
    } catch {
      /* try next key */
    }
  }
  if (!verified) throw invalid();

  const claims = payload as Partial<IdTokenClaims>;
  const audiences =
    typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  const now = Math.floor(Date.now() / 1000);
  const validAudience = audiences.includes(USTC_CLIENT_ID);
  if (
    claims.iss !== options.discovery.issuer ||
    typeof claims.sub !== "string" ||
    claims.sub === "" ||
    !validAudience ||
    (audiences.length > 1 && claims.azp !== USTC_CLIENT_ID) ||
    (claims.azp !== undefined && claims.azp !== USTC_CLIENT_ID) ||
    typeof claims.exp !== "number" ||
    claims.exp <= now - 30 ||
    typeof claims.iat !== "number" ||
    claims.iat <= 0 ||
    claims.iat > now + 30 ||
    (typeof claims.nbf === "number" && claims.nbf > now + 30) ||
    (options.nonce !== undefined &&
      (typeof claims.nonce !== "string" || !safeEqual(claims.nonce, options.nonce))) ||
    (options.expectedSubject !== undefined && claims.sub !== options.expectedSubject) ||
    (options.notBeforeIssuedAt !== undefined &&
      options.notBeforeIssuedAt > 0 &&
      claims.iat < Math.floor(options.notBeforeIssuedAt / 1000) - 30)
  ) {
    throw invalid();
  }
  if (typeof claims.at_hash === "string" && claims.at_hash !== "") {
    const digest = createHash("sha256").update(options.accessToken).digest();
    const expected = digest.subarray(0, 16).toString("base64url");
    if (!safeEqual(claims.at_hash, expected)) throw invalid();
  }
  return claims as IdTokenClaims;
}

interface Userinfo {
  sub: string;
  name?: string;
  email?: string;
}

async function fetchUserinfo(
  discovery: DiscoveryDocument,
  accessToken: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Userinfo> {
  const result = await fetchJsonWithMeta(
    discovery.userinfo_endpoint,
    {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "user-agent": "pi-ustc-subscription/0.1",
      },
    },
    fetchImpl,
    signal,
  );
  if (!result.ok) throw new Error(`读取学校用户信息失败 (HTTP ${result.status})`);
  if (!result.document || typeof result.document !== "object") throw new Error("学校用户信息格式无效");
  const record = result.document as Record<string, unknown>;
  if (typeof record.sub !== "string" || record.sub === "") throw new Error("学校用户信息缺少 subject");
  return {
    sub: record.sub,
    name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined,
    email: typeof record.email === "string" && record.email.trim() ? record.email.trim() : undefined,
  };
}

function extractNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function positiveInt(value: unknown): number | undefined {
  const n = extractNumber(value);
  return n !== undefined && n !== null && n > 0 ? Math.floor(n) : undefined;
}

/** 解析并校验 `/ai/api/v1/bootstrap` 响应。`allowInsecure` 仅供测试 mock 使用。 */
export function parseBootstrapDocument(
  document: unknown,
  options: { now?: number; trustUrl?: (url: URL) => boolean; idBase?: string } = {},
): BootstrapGateway {
  const now = options.now ?? Date.now();
  const trustUrl = options.trustUrl ?? defaultTrustUrl;
  if (!document || typeof document !== "object") throw new Error("学校模型配置格式无效");
  const record = document as Record<string, unknown>;
  const provider = record.inferenceProvider;
  const kind = record.inferenceCredentialKind;
  const scheme = record.inferenceGatewayAuthScheme;
  const headers = record.inferenceCustomHeaders;
  const baseRaw = record.inferenceGatewayBaseUrl;
  const key = record.inferenceGatewayApiKey;
  const rawModels = record.inferenceModels;
  if (provider !== "gateway" || (kind !== undefined && kind !== "" && kind !== "static")) {
    throw new Error("不支持的学校模型配置（要求 static gateway）");
  }
  if (scheme !== undefined && scheme !== "" && scheme !== "bearer") {
    throw new Error("不支持的学校模型鉴权方式（要求 bearer）");
  }
  if (headers && typeof headers === "object" && Object.keys(headers as object).length > 0) {
    throw new Error("学校模型配置包含不支持的额外请求头");
  }
  if (typeof baseRaw !== "string" || typeof key !== "string" || key === "" || hasCrlf(key)) {
    throw new Error("学校模型网关地址或 API Key 无效");
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(baseRaw);
  } catch {
    throw new Error("学校模型网关地址无效");
  }
  if (!trustUrl(baseUrl)) throw new Error("学校模型网关必须使用校园信任的 HTTPS 地址");
  let normalizedBase = baseUrl.href.replace(/\/+$/u, "");
  if (!normalizedBase.endsWith("/v1")) normalizedBase += "/v1";
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    throw new Error("学校模型目录为空或格式无效");
  }
  const models: GatewayModelInfo[] = [];
  for (const raw of rawModels) {
    if (typeof raw === "string") {
      const id = raw.trim();
      if (!id) throw new Error("学校模型目录包含空模型名");
      models.push({ id });
      continue;
    }
    if (!raw || typeof raw !== "object") throw new Error("学校模型目录格式无效");
    const entry = raw as Record<string, unknown>;
    const name = entry.name;
    if (typeof name !== "string" || name.trim() === "") throw new Error("学校模型目录条目缺少 name");
    const displayName = typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : name.trim();
    const contextWindow = positiveInt(entry.contextWindow);
    const maxOutputTokens = positiveInt(entry.maxOutputTokens);
    models.push({
      id: name.trim(),
      name: displayName,
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
    });
  }
  const expiresRaw = record.expiresAt;
  const expiresNumber = extractNumber(expiresRaw);
  let expiresAt: number | null = null;
  if (expiresRaw !== undefined && expiresRaw !== null && expiresRaw !== "") {
    if (expiresNumber === null || expiresNumber <= 0) throw new Error("学校模型配置过期时间无效");
    const ms = expiresNumber >= 1e12 ? expiresNumber : expiresNumber * 1000;
    if (ms <= now) throw new Error("学校模型配置已过期");
    expiresAt = ms;
  }
  let recheckMinutes = extractNumber(record.configRecheckIntervalMinutes) ?? 10;
  if (!Number.isFinite(recheckMinutes) || recheckMinutes <= 0 || recheckMinutes > 60) recheckMinutes = 10;
  const refreshAt = Math.min(now + recheckMinutes * 60_000, expiresAt ?? Number.POSITIVE_INFINITY);
  return { baseUrl: normalizedBase, apiKey: key, models, expiresAt, refreshAt };
}

async function fetchBootstrapGateway(
  accessToken: string,
  options: {
    idBase: string;
    fetchImpl: typeof fetch;
    trustUrl: (url: URL) => boolean;
    signal?: AbortSignal;
  },
): Promise<BootstrapGateway> {
  const result = await fetchJsonWithMeta(
    `${options.idBase}/ai/api/v1/bootstrap`,
    {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "user-agent": "pi-ustc-subscription/0.1",
      },
    },
    options.fetchImpl,
    options.signal,
  );
  if (result.status === 401 || result.status === 403) {
    throw new Error("学校模型配置被拒绝，请检查账号权限或重新运行 /login ustc");
  }
  if (!result.ok) {
    const detail = errorDetail(result.document, result.text);
    throw new Error(`获取学校模型配置失败 (HTTP ${result.status})${detail ? `: ${detail}` : ""}`);
  }
  return parseBootstrapDocument(result.document, {
    trustUrl: options.trustUrl,
    idBase: options.idBase,
  });
}

export interface GatewayAuth {
  apiKey: string;
  baseUrl: string;
}

export interface UstcOAuthProvider {
  name: string;
  isSubscription: boolean;
  loginLabel: string;
  signedInLabel: string;
  login(interaction: ProviderAuthInteraction, options?: unknown): Promise<UstcOAuthCredential>;
  refresh(credential: UstcOAuthCredential, signal: AbortSignal): Promise<UstcOAuthCredential>;
  toAuth(credential: UstcOAuthCredential): Promise<GatewayAuth>;
  /** 供模型列表刷新使用的网关凭据解析。 */
  resolveGateway(credential: UstcOAuthCredential, signal?: AbortSignal): Promise<GatewayAuth>;
  /** 供测试/诊断：按 access token 刷新 bootstrap 缓存。 */
  refreshBootstrap(accessToken: string, signal?: AbortSignal): Promise<BootstrapGateway>;
}

export function createUstcOAuth(options: UstcOAuthOptions = {}): UstcOAuthProvider {
  const idBase = normalizeIdBase(options.idBase);
  const fetchImpl = options.fetchImpl ?? fetch;
  const trustUrl = options.trustUrl ?? defaultTrustUrl;
  const jwksCache = new Map<string, { keys: unknown[]; expiresAt: number }>();
  const bootstrapCache = new Map<string, { gateway: BootstrapGateway; cachedAt: number }>();

  const cacheKey = (accessToken: string) => createHash("sha256").update(accessToken).digest("hex");

  async function loadBootstrap(accessToken: string, signal?: AbortSignal): Promise<BootstrapGateway> {
    const key = cacheKey(accessToken);
    const cached = bootstrapCache.get(key);
    const now = Date.now();
    if (cached && now < cached.gateway.refreshAt) return cached.gateway;
    const gateway = await fetchBootstrapGateway(accessToken, { idBase, fetchImpl, trustUrl, signal });
    bootstrapCache.set(key, { gateway, cachedAt: now });
    return gateway;
  }

  function rememberGateway(accessToken: string, gateway: BootstrapGateway): void {
    bootstrapCache.set(cacheKey(accessToken), { gateway, cachedAt: Date.now() });
  }

  function credentialGateway(credential: UstcOAuthCredential): GatewayAuth | undefined {
    if (!credential.gatewayApiKey || !credential.gatewayBaseUrl) return undefined;
    if (
      typeof credential.gatewayExpiresAt === "number" &&
      Date.now() >= credential.gatewayExpiresAt - 30_000
    ) {
      return undefined;
    }
    return { apiKey: credential.gatewayApiKey, baseUrl: credential.gatewayBaseUrl };
  }

  async function resolveGateway(
    credential: UstcOAuthCredential,
    signal?: AbortSignal,
  ): Promise<GatewayAuth> {
    const cached = credentialGateway(credential);
    if (cached) return cached;
    const gateway = await loadBootstrap(credential.access, signal);
    return { apiKey: gateway.apiKey, baseUrl: gateway.baseUrl };
  }

  async function buildCredential(
    token: TokenResponse,
    context: {
      discovery: DiscoveryDocument;
      nonce?: string;
      expectedSubject?: string;
      notBeforeIssuedAt?: number;
      authorization: "browser" | "device";
      signal?: AbortSignal;
    },
  ): Promise<UstcOAuthCredential> {
    const claims = await verifyIdToken({
      idToken: token.idToken,
      discovery: context.discovery,
      nonce: context.nonce,
      accessToken: token.access,
      expectedSubject: context.expectedSubject,
      notBeforeIssuedAt: context.notBeforeIssuedAt,
      fetchImpl,
      signal: context.signal,
      jwksCache,
    });
    if (context.expectedSubject && claims.sub !== context.expectedSubject) {
      throw new Error("刷新后的登录身份发生变化，请重新登录");
    }
    const userinfo = await fetchUserinfo(context.discovery, token.access, fetchImpl, context.signal);
    if (userinfo.sub !== claims.sub) throw new Error("OIDC userinfo subject 不匹配");
    const gateway = await loadBootstrap(token.access, context.signal);
    rememberGateway(token.access, gateway);
    const now = Date.now();
    const accessExpiresAt = now + token.expiresIn * 1000;
    const expires = Math.min(
      accessExpiresAt,
      gateway.expiresAt ?? Number.POSITIVE_INFINITY,
      gateway.refreshAt + PI_OAUTH_REFRESH_EARLY_MS,
    );
    return {
      type: "oauth",
      access: token.access,
      refresh: token.refresh,
      expires,
      accessExpiresAt,
      subject: claims.sub,
      label: userinfo.name ?? "科大账号",
      ...(userinfo.email ? { email: userinfo.email } : {}),
      gatewayApiKey: gateway.apiKey,
      gatewayBaseUrl: gateway.baseUrl,
      gatewayExpiresAt: gateway.expiresAt,
      availableModelIds: gateway.models.map((model) => model.id),
      authorization: context.authorization,
    };
  }

  async function loginBrowser(interaction: ProviderAuthInteraction): Promise<UstcOAuthCredential> {
    const discovery = await loadDiscovery(idBase, fetchImpl, trustUrl, interaction.signal);
    const { verifier, challenge } = generatePkce();
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const requireIss = discovery.authorization_response_iss_parameter_supported === true;
    const callback = await startCallbackServer({ state, issuer: discovery.issuer, requireIss }, interaction.signal);
    let manualAbort: AbortController | undefined;
    try {
      const authorizeUrl = new URL(discovery.authorization_endpoint);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("client_id", USTC_CLIENT_ID);
      authorizeUrl.searchParams.set("redirect_uri", callback.redirectUri);
      authorizeUrl.searchParams.set("scope", USTC_OIDC_SCOPE);
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("nonce", nonce);
      authorizeUrl.searchParams.set("code_challenge", challenge);
      authorizeUrl.searchParams.set("code_challenge_method", "S256");

      interaction.notify({
        type: "auth_url",
        url: authorizeUrl.toString(),
        instructions:
          "在浏览器完成中国科大统一身份认证。若本机回调未完成，请粘贴浏览器地址栏中的完整回调链接（只有本次登录的 127.0.0.1 链接有效）。",
      });

      manualAbort = new AbortController();
      let manualError: Error | undefined;
      const manualPromise = interaction
        .prompt({
          type: "manual_code",
          message: "完成浏览器登录后，如未自动回调，请粘贴完整回调链接：",
          placeholder: callback.redirectUri,
          signal: AbortSignal.any([interaction.signal, manualAbort.signal]),
        })
        .then((input) => {
          callback.cancel();
          return input;
        })
        .catch((error: unknown) => {
          manualError = error instanceof Error ? error : new Error(String(error));
          callback.cancel();
          return "";
        });

      let params: CallbackParams;
      const callbackResult = await callback.wait();
      if (callbackResult) {
        params = callbackResult;
      } else {
        const input = await manualPromise;
        if (manualError) throw manualError;
        params = parseManualCallbackInput(input, {
          redirectUri: callback.redirectUri,
          state,
          issuer: discovery.issuer,
          requireIss,
        });
      }
      manualAbort.abort();
      interaction.notify({ type: "progress", message: "正在校验登录并获取学校模型配置…" });
      const token = await requestToken(
        discovery.token_endpoint,
        {
          grant_type: "authorization_code",
          client_id: USTC_CLIENT_ID,
          code: params.code,
          code_verifier: verifier,
          redirect_uri: callback.redirectUri,
        },
        fetchImpl,
        interaction.signal,
        true,
      );
      return await buildCredential(token, {
        discovery,
        nonce,
        authorization: "browser",
        signal: interaction.signal,
      });
    } catch (error) {
      throw interaction.signal.aborted ? new Error("Login cancelled") : error;
    } finally {
      manualAbort?.abort();
      callback.close();
    }
  }

  async function loginDevice(interaction: ProviderAuthInteraction): Promise<UstcOAuthCredential> {
    const discovery = await loadDiscovery(idBase, fetchImpl, trustUrl, interaction.signal);
    if (!discovery.device_authorization_endpoint) {
      throw new Error("学校当前未提供设备码登录接口，请使用浏览器登录");
    }
    const startedAt = Date.now();
    const started = await fetchJsonWithMeta(
      discovery.device_authorization_endpoint,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          "user-agent": "pi-ustc-subscription/0.1",
        },
        body: new URLSearchParams({ client_id: USTC_CLIENT_ID, scope: USTC_OIDC_SCOPE }).toString(),
      },
      fetchImpl,
      interaction.signal,
      25_000,
    );
    if (!started.ok) {
      const detail = errorDetail(started.document, started.text);
      throw new Error(`学校设备授权失败 (HTTP ${started.status})${detail ? `: ${detail}` : ""}`);
    }
    const startedRecord = started.document as Record<string, unknown> | null;
    const deviceCode = startedRecord?.device_code;
    const userCode = startedRecord?.user_code;
    const verificationUriRaw =
      (typeof startedRecord?.verification_uri_complete === "string" && startedRecord.verification_uri_complete) ||
      (typeof startedRecord?.verification_uri === "string" && startedRecord.verification_uri) ||
      "";
    const expiresIn = positiveInt(startedRecord?.expires_in) ?? 600;
    let interval =
      options.devicePollIntervalSeconds !== undefined
        ? Math.max(0.01, options.devicePollIntervalSeconds)
        : Math.max(5, positiveInt(startedRecord?.interval) ?? 5);
    if (
      typeof deviceCode !== "string" ||
      deviceCode === "" ||
      deviceCode.length > 8192 ||
      typeof userCode !== "string" ||
      userCode === "" ||
      userCode === deviceCode ||
      userCode.length > 128
    ) {
      throw new Error("学校设备授权响应格式无效");
    }
    let verificationUrl: URL;
    try {
      verificationUrl = new URL(verificationUriRaw);
    } catch {
      throw new Error("学校设备授权链接无效");
    }
    if (!trustUrl(verificationUrl) || verificationUrl.href.includes(deviceCode)) {
      throw new Error("学校设备授权链接不在信任范围内");
    }

    interaction.notify({
      type: "device_code",
      userCode,
      verificationUri: verificationUrl.href,
      intervalSeconds: interval,
      expiresInSeconds: expiresIn,
    });

    const deadline = startedAt + expiresIn * 1000;
    let token: TokenResponse | undefined;
    while (Date.now() < deadline) {
      await sleep(Math.min(interval * 1000, Math.max(0, deadline - Date.now())), interaction.signal);
      if (Date.now() >= deadline) break;
      const poll = await fetchJsonWithMeta(
        discovery.token_endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
            "user-agent": "pi-ustc-subscription/0.1",
          },
          body: new URLSearchParams({
            grant_type: DEVICE_CODE_GRANT,
            client_id: USTC_CLIENT_ID,
            device_code: deviceCode,
          }).toString(),
        },
        fetchImpl,
        interaction.signal,
        25_000,
      );
      if (poll.ok) {
        token = parseTokenResponse(poll.document, true);
        break;
      }
      const record = poll.document && typeof poll.document === "object" ? (poll.document as Record<string, unknown>) : {};
      const oauthError = typeof record.error === "string" ? record.error : undefined;
      if (poll.status === 400 && oauthError === "authorization_pending") continue;
      if (poll.status === 400 && oauthError === "slow_down") {
        interval = Math.min(300, interval + 5);
        continue;
      }
      if (oauthError === "expired_token") throw new Error("设备授权已过期，请重新登录");
      if (oauthError === "access_denied") throw new Error("设备授权被拒绝");
      if (poll.status === 429 || poll.status >= 500) {
        interval = Math.min(300, interval * 2);
        continue;
      }
      const detail = errorDetail(poll.document, poll.text);
      throw new Error(`学校设备授权令牌请求失败 (HTTP ${poll.status})${detail ? `: ${detail}` : ""}`);
    }
    if (!token) throw new Error("设备授权已超时，请重新登录");
    interaction.notify({ type: "progress", message: "正在校验登录并获取学校模型配置…" });
    return await buildCredential(token, {
      discovery,
      notBeforeIssuedAt: startedAt,
      authorization: "device",
      signal: interaction.signal,
    });
  }

  async function login(interaction: ProviderAuthInteraction): Promise<UstcOAuthCredential> {
    const choice = await interaction.prompt({
      type: "select",
      message: "选择中国科大统一身份认证登录方式：",
      options: [
        { id: "browser", label: "浏览器登录（推荐，本机自动回调）" },
        { id: "device", label: "设备码登录（远程/无浏览器）" },
      ],
    });
    interaction.signal.throwIfAborted();
    if (choice === "device") return loginDevice(interaction);
    return loginBrowser(interaction);
  }

  async function refresh(
    credential: UstcOAuthCredential,
    signal: AbortSignal,
  ): Promise<UstcOAuthCredential> {
    if (typeof credential.refresh !== "string" || credential.refresh === "") {
      throw new Error("科大登录缺少刷新令牌，请重新运行 /login ustc");
    }
    const discovery = await loadDiscovery(idBase, fetchImpl, trustUrl, signal);
    let access = credential.access;
    let refreshToken = credential.refresh;
    let accessExpiresAt = credential.accessExpiresAt ?? credential.expires;
    let subject = credential.subject;
    let label = credential.label;
    let email = credential.email;

    if (Date.now() >= accessExpiresAt - 60_000) {
      const token = await requestToken(
        discovery.token_endpoint,
        {
          grant_type: "refresh_token",
          client_id: USTC_CLIENT_ID,
          refresh_token: refreshToken,
        },
        fetchImpl,
        signal,
        false,
      );
      if (token.idToken) {
        await verifyIdToken({
          idToken: token.idToken,
          discovery,
          accessToken: token.access,
          expectedSubject: subject,
          fetchImpl,
          signal,
          jwksCache,
        });
      } else {
        const userinfo = await fetchUserinfo(discovery, token.access, fetchImpl, signal);
        if (subject && userinfo.sub !== subject) throw new Error("刷新后的登录身份发生变化，请重新登录");
        subject = userinfo.sub;
        label = userinfo.name ?? label;
        email = userinfo.email ?? email;
      }
      access = token.access;
      refreshToken = token.refresh || refreshToken;
      accessExpiresAt = Date.now() + token.expiresIn * 1000;
    }

    const gateway = await loadBootstrap(access, signal);
    rememberGateway(access, gateway);
    const expires = Math.min(
      accessExpiresAt,
      gateway.expiresAt ?? Number.POSITIVE_INFINITY,
      gateway.refreshAt + PI_OAUTH_REFRESH_EARLY_MS,
    );
    return {
      ...credential,
      type: "oauth",
      access,
      refresh: refreshToken,
      expires,
      accessExpiresAt,
      ...(subject ? { subject } : {}),
      ...(label ? { label } : {}),
      ...(email ? { email } : {}),
      gatewayApiKey: gateway.apiKey,
      gatewayBaseUrl: gateway.baseUrl,
      gatewayExpiresAt: gateway.expiresAt,
      availableModelIds: gateway.models.map((model) => model.id),
    };
  }

  async function toAuth(credential: UstcOAuthCredential): Promise<GatewayAuth> {
    return resolveGateway(credential, undefined);
  }

  return {
    name: "中国科大统一身份认证（词元计划）",
    isSubscription: true,
    loginLabel: "使用科大统一身份认证登录",
    signedInLabel: "已连接中国科大词元计划",
    login,
    refresh,
    toAuth,
    resolveGateway,
    refreshBootstrap: loadBootstrap,
  };
}

/** 用 OAuth access token 查询官方用量接口。 */
export async function fetchOfficialUsage(
  accessToken: string,
  options: {
    idBase?: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
    trustUrl?: (url: URL) => boolean;
  } = {},
): Promise<unknown> {
  const idBase = normalizeIdBase(options.idBase);
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${idBase}/ai/api/v1/usage`;
  const result = await fetchJsonWithMeta(
    url,
    {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "user-agent": "pi-ustc-subscription/0.1",
      },
    },
    fetchImpl,
    options.signal,
  );
  if (result.status === 401 || result.status === 403) {
    throw new Error("统一认证凭据无法查询官方用量（可能需要重新登录）");
  }
  if (!result.ok) {
    const detail = errorDetail(result.document, result.text);
    throw new Error(`官方用量查询失败 (HTTP ${result.status})${detail ? `: ${detail}` : ""}`);
  }
  return result.document;
}
