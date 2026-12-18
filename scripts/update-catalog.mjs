#!/usr/bin/env node
// 从中国科大官方平台公开模型目录生成静态元数据快照。
// 保存模型 ID / 显示名 / 模式 / 上下文等元数据，以及平台额度系数（仅作为未维护模型的倍率估算输入）。
// 平台额度不是真实人民币/美元；Pi 成本使用 first-party-prices.ts 的第一方美元价目。
// 运行：npm run update-catalog
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const url = process.env.USTC_CATALOG_URL || "https://llm.ustc.edu.cn/api/models/public";
let models;
if (url.startsWith("file://")) {
  models = JSON.parse(readFileSync(new URL(url), "utf8"));
} else {
  const response = await fetch(url, { headers: { accept: "application/json", "user-agent": "pi-ustc-subscription-catalog/1.0" } });
  if (!response.ok) {
    console.error(`HTTP ${response.status}: ${await response.text()}`);
    process.exit(1);
  }
  models = await response.json();
}
const slim = models.map((m) => ({
  litellm_model_name: m.litellm_model_name ?? null,
  display_name: m.display_name ?? null,
  mode: m.mode ?? null,
  status: m.status ?? null,
  is_visible: m.is_visible ?? null,
  context_window: m.context_window ?? null,
  supplier_unit_name: m.supplier_unit_name ?? null,
  // 平台额度系数（自定义代币，不是货币价格）
  quota_input: m.input_price_per_million_tokens ?? null,
  quota_output: m.output_price_per_million_tokens ?? null,
  quota_cache_read: m.cache_read_input_price_per_million_tokens ?? null,
  quota_cache_write: m.cache_creation_input_price_per_million_tokens ?? null,
}));
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = `// 自动生成：scripts/update-catalog.mjs（数据源 ${url}）\n// 生成时间：${new Date().toISOString()}\n// 元数据 + 平台额度系数（自定义代币，不是货币）；第一方美元价目见 src/first-party-prices.ts。\n\nexport interface CatalogSnapshotEntry {\n  litellm_model_name: string;\n  display_name: string | null;\n  mode: string | null;\n  status: string | null;\n  is_visible: boolean | null;\n  context_window: number | null;\n  supplier_unit_name: string | null;\n  quota_input: number | null;\n  quota_output: number | null;\n  quota_cache_read: number | null;\n  quota_cache_write: number | null;\n}\n\nexport const OFFICIAL_CATALOG_SNAPSHOT: CatalogSnapshotEntry[] = ${JSON.stringify(slim, null, 2)};\n`;
writeFileSync(join(root, "src/catalog-snapshot.ts"), out);
console.log(`Wrote ${slim.length} models to src/catalog-snapshot.ts`);
