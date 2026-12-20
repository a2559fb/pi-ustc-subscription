import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatQuotaPanel,
  formatQuotaStatus,
  formatQuotaSummary,
  mergeQuotaSnapshot,
  parseKeyInfoDocument,
  parseQuotaStatusStyle,
  parseUsageDocument,
  snapshotSeverity,
} from "../src/quota.ts";
import { parsePublicCatalog, buildUstcModels } from "../src/catalog.ts";

const keyInfoDoc = {
  key: "hash",
  info: {
    key_alias: "demo_alias",
    status: "active",
    rpm_limit: 20,
    max_parallel_requests: 20,
    metadata: { platform_budget_scope: "user" },
    budget_limits: [
      { reset_at: "2026-12-19T00:00:00+08:00", max_budget: 30.0, budget_duration: "3h" },
      { reset_at: "2026-12-19T00:00:00+08:00", max_budget: 70.0, budget_duration: "12h" },
    ],
    budget_limits_usage: {
      "3h": { current_spend: 2.5011 },
      "12h": { current_spend: 3.0906 },
    },
    spend: 2868.06,
    total_spend: 2336.48,
  },
};

const usageDoc = {
  status: "ok",
  as_of: "2026-12-18T21:40:00+08:00",
  data_updated_at: "2026-12-18T21:39:30+08:00",
  freshness: "fresh",
  key: {
    name: "test",
    status: "active",
    usage_status: "ok",
    error_code: null,
    budget_windows: [
      { budget_duration: "3h", max_budget: 30, current_spend: 2, remaining_budget: 28, reset_at: "2026-12-19T00:00:00+08:00", status: "ok", limit_status: "limited" },
      { budget_duration: "12h", max_budget: "70", current_spend: "4.25", remaining_budget: "65.75", reset_at: "2026-12-19T00:00:00+08:00", status: "ok", limit_status: "limited" },
    ],
    rate_limits: { rpm_limit: 20, tpm_limit: null, max_parallel_requests: 20 },
  },
  account: {
    scope: "user",
    shared: true,
    spend: 5.5,
    max_budget: 100,
    budget_duration: "24h",
    reset_at: "2026-12-19T00:00:00+08:00",
    status: "ok",
    limit_status: "limited",
  },
};

test("parseKeyInfoDocument extracts key windows, scope and rate limits", () => {
  const parsed = parseKeyInfoDocument(keyInfoDoc);
  assert.equal(parsed.platformScope, "user");
  assert.equal(parsed.rpmLimit, 20);
  assert.equal(parsed.maxParallelRequests, 20);
  assert.equal(parsed.windows.length, 2);
  const w3 = parsed.windows.find((w) => w.id === "3h")!;
  assert.equal(w3.used, 2.5011);
  assert.equal(w3.limit, 30);
  assert.ok(Math.abs(w3.remaining! - 27.4989) < 1e-9);
  assert.equal(w3.resetAt, "2026-12-18T16:00:00.000Z");
});

test("parseUsageDocument extracts key windows and shared account 24h", () => {
  const parsed = parseUsageDocument(usageDoc);
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.freshness, "fresh");
  assert.equal(parsed.windows.length, 3);
  const account = parsed.windows.find((w) => w.scope === "user")!;
  assert.equal(account.id, "24h");
  assert.equal(account.label, "用户共享");
  assert.equal(account.used, 5.5);
  assert.equal(account.limit, 100);
  assert.equal(account.remaining, 94.5);
  assert.equal(parsed.rpmLimit, 20);
});

test("parseUsageDocument ignores stale, unlimited and broken snapshots", () => {
  assert.equal(parseUsageDocument({ ...usageDoc, freshness: "stale" }).windows.length, 0);
  const withUnlimited = structuredClone(usageDoc);
  withUnlimited.key.budget_windows[0]!.limit_status = "unlimited";
  withUnlimited.key.budget_windows[1]!.status = "error";
  withUnlimited.account.spend = null as any;
  withUnlimited.account.status = "unavailable";
  const parsed = parseUsageDocument(withUnlimited);
  assert.equal(parsed.windows.length, 0);
});

test("parseUsageDocument falls back to resets_in_seconds when reset_at is missing", () => {
  const doc = structuredClone(usageDoc) as any;
  delete doc.key.budget_windows[0].reset_at;
  doc.key.budget_windows[0].resets_in_seconds = 3600;
  delete doc.account.reset_at;
  doc.account.resets_in_seconds = 7200;
  const now = 1_000_000;
  const parsed = parseUsageDocument(doc, now);
  assert.equal(parsed.windows.find((w) => w.id === "3h")!.resetAt, new Date(now + 3_600_000).toISOString());
  assert.equal(parsed.windows.find((w) => w.id === "24h")!.resetAt, new Date(now + 7_200_000).toISOString());
  // reset_at 存在时优先于 resets_in_seconds
  const normal = parseUsageDocument(usageDoc, now);
  assert.equal(normal.windows[0]!.resetAt, "2026-12-18T16:00:00.000Z");
});

test("mergeQuotaSnapshot prefers live key windows and adds account 24h", () => {
  const keyInfo = parseKeyInfoDocument(keyInfoDoc);
  const usage = parseUsageDocument(usageDoc);
  const snapshot = mergeQuotaSnapshot({ mode: "oauth", keyInfo, usage, fetchedAt: 1_000 });
  assert.equal(snapshot.source, "mixed");
  assert.equal(snapshot.windows.length, 3);
  assert.deepEqual(snapshot.windows.map((w) => w.id), ["3h", "12h", "24h"]);
  assert.equal(snapshot.windows[0]!.used, 2.5011);
  assert.equal(snapshot.windows[2]!.label, "用户共享");
  assert.equal(snapshot.accountLabel, "demo_alias");
});

test("quota display uses percentages only, never currency symbols", () => {
  const keyInfo = parseKeyInfoDocument(keyInfoDoc);
  const usage = parseUsageDocument(usageDoc);
  const snapshot = mergeQuotaSnapshot({ mode: "oauth", keyInfo, usage, fetchedAt: 1_000, accountLabel: "测试用户" });
  const style = parseQuotaStatusStyle({
    windows: ["fiveHour", "weekly"],
    display: { format: "{remaining}%/{label} · {reset}", separator: " | ", resetFormat: "compact" },
  });
  const status = formatQuotaStatus(snapshot, { fg: (_color, text) => text }, style)!;
  assert.equal(status, "92%/3h | 96%/12h | 94%/24h");
  assert.ok(!status.includes("2h20m"));
  assert.ok(!status.includes("USTC 剩"));
  assert.ok(!status.includes("↻"));
  assert.ok(!status.includes("¥"));
  assert.ok(!status.includes("$"));

  const lines = formatQuotaPanel(
    snapshot,
    {
      id: "deepseek-flash",
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      priceReference: "DeepSeek V4.1 Flash",
      priceEstimated: false,
    },
    { now: Date.parse("2026-12-18T13:40:00Z") },
  );
  const text = lines.join("\n");
  assert.match(text, /中国科大词元计划/);
  // pi-usage /usage 风格：每个窗口显示标签、进度条与 used%
  assert.match(text, /3h \(Key\)/);
  assert.match(text, /8% used/);
  assert.match(text, /4% used/);
  assert.match(text, /6% used/);
  assert.match(text, /[█░]{30}/);
  assert.match(text, /当前模型: deepseek-flash \(DeepSeek V4\.1 Flash\)/);
  assert.match(text, /参考价 \(USD\/百万 Token\)/);
  assert.match(text, /输入 \$0\.3/);
  assert.match(text, /输出 \$1\.2/);
  assert.match(text, /Updated 2026-12-18 21:39:30/);
  assert.match(text, /平台额度是自定义代币/);
  assert.ok(!text.includes("重置时间:"));
  assert.ok(!text.includes("倒计时"));
  assert.ok(!text.includes("12-19 00:00"));
  assert.ok(!text.includes("¥"));
  assert.ok(!text.includes("tokens"));
  assert.ok(!text.includes("折算"));

  const summary = formatQuotaSummary(snapshot);
  assert.match(summary, /已用 8\.3%，剩余 91\.7%/);
  assert.ok(!summary.includes("¥"));
  assert.ok(!summary.includes("重置"));
});

test("severity thresholds use remaining percentage", () => {
  const make = (remaining: number) => ({
    mode: "apikey" as const,
    source: "key-info" as const,
    fetchedAt: 0,
    windows: [{ id: "3h", scope: "key", label: "Key", used: 100 - remaining, limit: 100, remaining, resetAt: null }],
  });
  assert.equal(snapshotSeverity(make(50)), "success");
  assert.equal(snapshotSeverity(make(31)), "success");
  assert.equal(snapshotSeverity(make(30)), "warning");
  assert.equal(snapshotSeverity(make(11)), "warning");
  assert.equal(snapshotSeverity(make(10)), "error");
  assert.equal(snapshotSeverity(make(0)), "error");
});

test("quota status style follows pi-usage config and per-window colors", () => {
  const style = parseQuotaStatusStyle({
    windows: ["fiveHour", "weekly"],
    display: {
      status: true,
      format: "{remaining}%/{label} · {reset}",
      separator: " | ",
      resetFormat: "compact",
    },
    providers: {
      ustc: {
        windows: ["24h", "3h"],
        display: { format: "{percent}% used/{label} ({stale}) {reset}" },
      },
    },
  });
  assert.equal(style.enabled, true);
  assert.deepEqual(style.windows, ["24h", "3h"]);
  assert.equal(style.format, "{percent}% used/{label} ({stale}) {reset}");
  assert.equal(style.separator, " | ");

  const snapshot = {
    mode: "apikey" as const,
    source: "key-info" as const,
    fetchedAt: 0,
    stale: true,
    windows: [
      { id: "3h", scope: "key", label: "Key", used: 50, limit: 100, remaining: 50, resetAt: "2026-12-19T00:00:00+08:00" },
      { id: "24h", scope: "user", label: "用户共享", used: 80, limit: 100, remaining: 20, resetAt: "2026-12-19T00:00:00+08:00" },
    ],
  };
  const colors: string[] = [];
  const status = formatQuotaStatus(
    snapshot,
    { fg: (color, text) => { colors.push(color); return `[${color}]${text}`; } },
    style,
  )!;
  assert.equal(status, "[warning]80% used/24h ((stale)) | [dim]50% used/3h ((stale))");
  assert.ok(!status.includes("2h20m"));
  assert.deepEqual(colors, ["warning", "dim"]);

  const disabled = parseQuotaStatusStyle({ display: { status: false } });
  assert.equal(formatQuotaStatus(snapshot, undefined, disabled), undefined);

  const providerFiltered = parseQuotaStatusStyle({ providers: { ustc: { windows: ["12h"] } } });
  assert.equal(formatQuotaStatus(snapshot, undefined, providerFiltered), undefined);
});

test("quota status colors match pi-usage used-percent thresholds", () => {
  const style = parseQuotaStatusStyle({});
  assert.deepEqual(style.colors, {
    normal: "dim",
    warning: { at: 80, color: "warning" },
    critical: { at: 90, color: "error" },
  });
  const snapshot = {
    mode: "apikey" as const,
    source: "key-info" as const,
    fetchedAt: 0,
    windows: [
      { id: "3h", scope: "key", label: "Key", used: 79, limit: 100, remaining: 21, resetAt: null },
      { id: "12h", scope: "key", label: "Key", used: 80, limit: 100, remaining: 20, resetAt: null },
      { id: "24h", scope: "user", label: "用户共享", used: 90, limit: 100, remaining: 10, resetAt: null },
    ],
  };
  const colors: string[] = [];
  const status = formatQuotaStatus(snapshot, { fg: (color, text) => { colors.push(color); return text; } }, style)!;
  assert.equal(status, "79%/3h 80%/12h 90%/24h");
  assert.deepEqual(colors, ["dim", "warning", "error"]);
});

test("API Key mode panel explains missing 24h window", () => {
  const keyInfo = parseKeyInfoDocument(keyInfoDoc);
  const snapshot = mergeQuotaSnapshot({ mode: "apikey", keyInfo, usage: null });
  assert.equal(snapshot.windows.length, 2);
  const text = formatQuotaPanel(snapshot, null).join("\n");
  assert.match(text, /只返回 Key 级窗口/);
  assert.match(text, /统一身份认证/);
  assert.match(text, /3h \(Key\)/);
});

test("official catalog metadata is used but USTC platform prices are ignored", () => {
  const entries = parsePublicCatalog([
    {
      litellm_model_name: "deepseek-flash",
      display_name: "deepseekV4.1",
      mode: "chat",
      status: "published",
      is_visible: true,
      context_window: 1000000,
      input_price_per_million_tokens: 99,
      output_price_per_million_tokens: 99,
      cache_read_input_price_per_million_tokens: 99,
      cache_creation_input_price_per_million_tokens: 99,
    },
    {
      litellm_model_name: "deepseek-flash-1",
      display_name: "deepseekV4.1",
      mode: "chat",
      status: "published",
      is_visible: true,
      context_window: null,
    },
    {
      litellm_model_name: "decision",
      display_name: "d3-turbo",
      mode: "decisions",
      status: "published",
      is_visible: true,
    },
    {
      litellm_model_name: "new-model",
      display_name: "New Model",
      mode: "chat",
      status: "published",
      is_visible: true,
      context_window: 128000,
      // 平台额度系数（自定义代币），不是美元
      input_price_per_million_tokens: 1,
      output_price_per_million_tokens: 1,
      cache_read_input_price_per_million_tokens: 0.1,
      cache_creation_input_price_per_million_tokens: 0,
    },
  ]);
  const models = buildUstcModels({
    snapshot: [],
    publicEntries: entries,
    authorizedIds: new Set([
      "deepseek-flash",
      "deepseek-flash-1",
      "decision",
      "glm-5.3-flash",
      "qwen-flash",
      "qwen-chat",
      "qwen-reasoner",
      "qwen3.8-flash-next",
      "k3",
      "smart/default",
      "smart/reasoning",
      "new-model",
    ]),
  });
  const byId = new Map(models.map((m) => [m.id, m]));
  assert.ok(!byId.has("decision"));
  assert.ok(!byId.has("k3"));
  assert.ok(!byId.has("smart/default"));
  assert.ok(!byId.has("smart/reasoning"));
  assert.equal(models[0]!.id, "deepseek-flash");
  assert.equal(models[1]!.id, "qwen-flash");
  assert.deepEqual(byId.get("deepseek-flash")!.cost, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 });
  assert.equal(byId.get("deepseek-flash")!.contextWindow, 1_000_000);
  assert.equal(byId.get("deepseek-flash")!.maxTokens, 393216);
  assert.equal(byId.get("deepseek-flash-1")!.contextWindow, 1_000_000);
  assert.deepEqual(byId.get("glm-5.3-flash")!.cost, { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 });
  assert.deepEqual(byId.get("qwen-flash")!.cost, { input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0.075 });
  assert.deepEqual(byId.get("qwen-chat")!.cost, { input: 0.5, output: 3, cacheRead: 0.1, cacheWrite: 0.625 });
  assert.deepEqual(byId.get("qwen-reasoner")!.cost, { input: 0.5, output: 3, cacheRead: 0.1, cacheWrite: 0.625 });
  assert.deepEqual(byId.get("qwen3.8-flash-next")!.cost, { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 });
  // 未维护的模型：按平台额度倍率（1/1/0.1/0）× deepseek-flash 基准折算
  assert.deepEqual(byId.get("new-model")!.cost, { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
});
