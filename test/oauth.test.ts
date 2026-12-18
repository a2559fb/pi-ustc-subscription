import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, createSign, createHash } from "node:crypto";
import { createUstcOAuth, parseBootstrapDocument, parseManualCallbackInput } from "../src/oauth.ts";

interface MockState {
  nonce: string;
  devicePolls: number;
  refreshCalls: number;
  bootstrapCalls: number;
  usedRefresh: boolean;
  userinfoSub: string;
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function startMockIdp() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig", alg: "RS256" };
  const state: MockState = {
    nonce: "",
    devicePolls: 0,
    refreshCalls: 0,
    bootstrapCalls: 0,
    usedRefresh: false,
    userinfoSub: "subject-1",
  };
  let base = "";

  const signIdToken = (claims: Record<string, unknown>): string => {
    const header = { alg: "RS256", kid: "test-key" };
    const data = `${b64urlJson(header)}.${b64urlJson(claims)}`;
    const signature = createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url");
    return `${data}.${signature}`;
  };

  const nowSec = () => Math.floor(Date.now() / 1000);

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", base);
    const sendJson = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const readBody = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    };

    if (request.method === "GET" && url.pathname === "/oidc/.well-known/openid-configuration") {
      sendJson(200, {
        issuer: `${base}/oidc`,
        authorization_endpoint: `${base}/oidc/authorize`,
        token_endpoint: `${base}/oidc/token`,
        userinfo_endpoint: `${base}/oidc/userinfo`,
        jwks_uri: `${base}/oidc/jwks`,
        device_authorization_endpoint: `${base}/oidc/device_authorization`,
        authorization_response_iss_parameter_supported: true,
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/oidc/jwks") {
      sendJson(200, { keys: [jwk] });
      return;
    }
    if (request.method === "GET" && url.pathname === "/oidc/userinfo") {
      if (request.headers.authorization !== "Bearer access-1" && request.headers.authorization !== "Bearer access-2") {
        sendJson(401, { error: "invalid_token" });
        return;
      }
      sendJson(200, { sub: state.userinfoSub, name: "测试用户", email: "test@mail.ustc.edu.cn" });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oidc/device_authorization") {
      await readBody();
      sendJson(200, {
        device_code: "device-code-1",
        user_code: "TEST-CODE",
        verification_uri: `${base}/oidc/device`,
        verification_uri_complete: `${base}/oidc/device?user_code=TEST-CODE`,
        expires_in: 60,
        interval: 1,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oidc/token") {
      const form = new URLSearchParams(await readBody());
      const grant = form.get("grant_type");
      if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
        state.devicePolls += 1;
        if (state.devicePolls === 1) {
          sendJson(400, { error: "authorization_pending" });
          return;
        }
        if (form.get("client_id") !== "tokenworks" || form.get("device_code") !== "device-code-1") {
          sendJson(400, { error: "invalid_grant" });
          return;
        }
        const idToken = signIdToken({
          iss: `${base}/oidc`,
          sub: state.userinfoSub,
          aud: "tokenworks",
          iat: nowSec(),
          exp: nowSec() + 3600,
          at_hash: createHash16("access-1"),
        });
        sendJson(200, {
          access_token: "access-1",
          refresh_token: "refresh-1",
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (grant === "authorization_code") {
        if (
          form.get("client_id") !== "tokenworks" ||
          form.get("code") !== "browser-code" ||
          !(form.get("code_verifier") ?? "").length ||
          !(form.get("redirect_uri") ?? "").startsWith("http://127.0.0.1:")
        ) {
          sendJson(400, { error: "invalid_grant" });
          return;
        }
        const idToken = signIdToken({
          iss: `${base}/oidc`,
          sub: state.userinfoSub,
          aud: "tokenworks",
          nonce: state.nonce,
          iat: nowSec(),
          exp: nowSec() + 3600,
          at_hash: createHash16("access-1"),
        });
        sendJson(200, {
          access_token: "access-1",
          refresh_token: "refresh-1",
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      if (grant === "refresh_token") {
        state.refreshCalls += 1;
        if (form.get("client_id") !== "tokenworks" || form.get("refresh_token") !== "refresh-1") {
          sendJson(400, { error: "invalid_grant" });
          return;
        }
        state.usedRefresh = true;
        const idToken = signIdToken({
          iss: `${base}/oidc`,
          sub: state.userinfoSub,
          aud: "tokenworks",
          iat: nowSec(),
          exp: nowSec() + 3600,
          at_hash: createHash16("access-2"),
        });
        sendJson(200, {
          access_token: "access-2",
          refresh_token: "refresh-2",
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 3600,
        });
        return;
      }
      sendJson(400, { error: "unsupported_grant_type" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/ai/api/v1/bootstrap") {
      state.bootstrapCalls += 1;
      const auth = request.headers.authorization;
      if (auth !== "Bearer access-1" && auth !== "Bearer access-2") {
        sendJson(401, { error: "unauthorized" });
        return;
      }
      sendJson(200, {
        inferenceProvider: "gateway",
        inferenceCredentialKind: "static",
        inferenceGatewayBaseUrl: `${base}/gateway`,
        inferenceGatewayApiKey: state.usedRefresh ? "gw-key-2" : "gw-key-1",
        inferenceGatewayAuthScheme: "bearer",
        inferenceModels: [
          {
            name: "deepseek-flash",
            displayName: "DeepSeek V4.1 Flash",
            contextWindow: 1_000_000,
            maxOutputTokens: 393_216,
          },
          "qwen-chat",
        ],
        expiresAt: Date.now() + 3_600_000,
        configRecheckIntervalMinutes: 1,
      });
      return;
    }
    sendJson(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock address missing");
  base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createHash16(token: string): string {
  // at_hash = base64url(SHA-256(access_token)[0..16))
  return createHash("sha256").update(token).digest().subarray(0, 16).toString("base64url");
}

test("parseManualCallbackInput validates state, iss and callback URL", () => {
  const expected = {
    redirectUri: "http://127.0.0.1:1234/oauth/callback",
    state: "state-1",
    issuer: "https://id.ustc.edu.cn/oidc",
    requireIss: true,
  };
  const ok = parseManualCallbackInput(
    "http://127.0.0.1:1234/oauth/callback?code=abc&state=state-1&iss=https%3A%2F%2Fid.ustc.edu.cn%2Foidc",
    expected,
  );
  assert.equal(ok.code, "abc");
  assert.throws(
    () =>
      parseManualCallbackInput(
        "http://127.0.0.1:1234/oauth/callback?code=abc&state=wrong&iss=https%3A%2F%2Fid.ustc.edu.cn%2Foidc",
        expected,
      ),
    /state/,
  );
  assert.throws(
    () =>
      parseManualCallbackInput(
        "http://127.0.0.1:1234/oauth/callback?code=abc&state=state-1&iss=https%3A%2F%2Fevil.example",
        expected,
      ),
    /iss/,
  );
  assert.throws(
    () =>
      parseManualCallbackInput(
        "https://evil.example/callback?code=abc&state=state-1",
        expected,
      ),
    /回调链接/,
  );
});

test("parseBootstrapDocument normalizes gateway base and rejects untrusted hosts", () => {
  const now = Date.now();
  const parsed = parseBootstrapDocument(
    {
      inferenceProvider: "gateway",
      inferenceCredentialKind: "static",
      inferenceGatewayBaseUrl: "https://api.llm.ustc.edu.cn",
      inferenceGatewayApiKey: "sk-gateway",
      inferenceGatewayAuthScheme: "bearer",
      inferenceModels: [
        { name: "deepseek-flash", displayName: "DeepSeek", contextWindow: 1000000, maxOutputTokens: 393216 },
        "qwen-chat",
      ],
      expiresAt: now + 3600_000,
      configRecheckIntervalMinutes: 5,
    },
    { now },
  );
  assert.equal(parsed.baseUrl, "https://api.llm.ustc.edu.cn/v1");
  assert.equal(parsed.apiKey, "sk-gateway");
  assert.deepEqual(parsed.models.map((m) => m.id), ["deepseek-flash", "qwen-chat"]);
  assert.equal(parsed.models[0]?.contextWindow, 1000000);
  assert.equal(parsed.models[0]?.maxOutputTokens, 393216);
  assert.ok(parsed.refreshAt <= now + 5 * 60_000);

  assert.throws(
    () =>
      parseBootstrapDocument({
        inferenceProvider: "gateway",
        inferenceGatewayBaseUrl: "https://evil.example",
        inferenceGatewayApiKey: "sk",
        inferenceModels: ["m"],
      }),
    /信任/,
  );
  assert.throws(
    () =>
      parseBootstrapDocument({
        inferenceProvider: "gateway",
        inferenceGatewayBaseUrl: "https://api.llm.ustc.edu.cn",
        inferenceGatewayApiKey: "sk",
        inferenceModels: ["m"],
        expiresAt: now - 1000,
      }),
    /过期/,
  );
});

test("OAuth browser flow: PKCE callback, ID token check, bootstrap and refresh", async () => {
  const mock = await startMockIdp();
  try {
    const oauth = createUstcOAuth({
      idBase: mock.base,
      trustUrl: (url) => url.hostname === "127.0.0.1",
    });
    const abort = new AbortController();
    const notifications: Array<{ type: string }> = [];
    let callbackStatus = 0;
    let callbackDone: Promise<void> | undefined;

    const interaction = {
      signal: abort.signal,
      notify(event: any) {
        notifications.push(event);
        if (event.type !== "auth_url") return;
        const authUrl = new URL(event.url);
        mock.state.nonce = authUrl.searchParams.get("nonce") ?? "";
        const redirect = new URL(authUrl.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "browser-code");
        redirect.searchParams.set("state", authUrl.searchParams.get("state")!);
        redirect.searchParams.set("iss", `${mock.base}/oidc`);
        callbackDone = fetch(redirect).then(async (response) => {
          callbackStatus = response.status;
          await response.text();
        });
      },
      prompt(prompt: any) {
        if (prompt.type === "select") return Promise.resolve("browser");
        if (prompt.type === "manual_code") {
          return new Promise<string>((_resolve, reject) => {
            prompt.signal?.addEventListener("abort", () => reject(new Error("manual prompt aborted")), { once: true });
          });
        }
        throw new Error(`unexpected prompt ${prompt.type}`);
      },
    };

    const credential = await oauth.login(interaction as any);
    await callbackDone;
    assert.equal(callbackStatus, 200);
    assert.ok(notifications.some((event) => event.type === "auth_url"));
    assert.equal(credential.type, "oauth");
    assert.equal(credential.access, "access-1");
    assert.equal(credential.refresh, "refresh-1");
    assert.equal(credential.subject, "subject-1");
    assert.equal(credential.label, "测试用户");
    assert.equal(credential.gatewayApiKey, "gw-key-1");
    assert.equal(credential.gatewayBaseUrl, `${mock.base}/gateway/v1`);
    assert.deepEqual(credential.availableModelIds, ["deepseek-flash", "qwen-chat"]);
    assert.ok(credential.expires > Date.now());

    const auth = await oauth.toAuth(credential);
    assert.deepEqual(auth, { apiKey: "gw-key-1", baseUrl: `${mock.base}/gateway/v1` });

    // 模拟 access token 到期，刷新应轮换 refresh token 并重新 bootstrap。
    const expired = { ...credential, accessExpiresAt: Date.now() - 1000, expires: Date.now() - 1000 };
    const refreshed = await oauth.refresh(expired, new AbortController().signal);
    assert.equal(mock.state.refreshCalls, 1);
    assert.equal(refreshed.access, "access-2");
    assert.equal(refreshed.refresh, "refresh-2");
    assert.equal(refreshed.gatewayApiKey, "gw-key-2");
    assert.equal(refreshed.subject, "subject-1");
    assert.equal(mock.state.userinfoSub, "subject-1");
  } finally {
    await mock.close();
  }
});

test("OAuth device flow: pending then token, bootstrap and gateway auth", async () => {
  const mock = await startMockIdp();
  try {
    const oauth = createUstcOAuth({
      idBase: mock.base,
      trustUrl: (url) => url.hostname === "127.0.0.1",
      devicePollIntervalSeconds: 0.02,
    });
    const abort = new AbortController();
    const events: any[] = [];
    const interaction = {
      signal: abort.signal,
      notify(event: any) {
        events.push(event);
      },
      prompt(prompt: any) {
        if (prompt.type === "select") return Promise.resolve("device");
        throw new Error(`unexpected prompt ${prompt.type}`);
      },
    };
    const credential = await oauth.login(interaction as any);
    const deviceEvent = events.find((event) => event.type === "device_code");
    assert.ok(deviceEvent);
    assert.equal(deviceEvent.userCode, "TEST-CODE");
    assert.ok(String(deviceEvent.verificationUri).includes("user_code=TEST-CODE"));
    assert.equal(mock.state.devicePolls, 2);
    assert.equal(credential.authorization, "device");
    assert.equal(credential.access, "access-1");
    assert.equal(credential.subject, "subject-1");
    assert.equal(credential.gatewayApiKey, "gw-key-1");
    const auth = await oauth.resolveGateway(credential);
    assert.deepEqual(auth, { apiKey: "gw-key-1", baseUrl: `${mock.base}/gateway/v1` });
  } finally {
    await mock.close();
  }
});
