import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  filterModelsByEnabled,
  formatEnabledModelsConfig,
  loadEnabledModelsConfig,
  modelIdEnabled,
  parseEnabledModelsConfig,
  saveEnabledModelsConfig,
  USTC_MODELS_CONFIG_FILENAME,
} from "../src/model-config.ts";

test("model enable config defaults to all disabled when missing, empty or malformed", () => {
  const dir = mkdtempSync(join(tmpdir(), "ustc-models-config-"));
  try {
    const missing = loadEnabledModelsConfig(dir);
    assert.equal(missing.enabledIds.size, 0);
    assert.equal(missing.error, undefined);

    writeFileSync(join(dir, USTC_MODELS_CONFIG_FILENAME), "{not json", "utf8");
    const malformed = loadEnabledModelsConfig(dir);
    assert.equal(malformed.enabledIds.size, 0);
    assert.match(malformed.error ?? "", /JSON/);

    writeFileSync(join(dir, USTC_MODELS_CONFIG_FILENAME), JSON.stringify({ enabledModels: "deepseek-flash" }), "utf8");
    const invalidShape = loadEnabledModelsConfig(dir);
    assert.equal(invalidShape.enabledIds.size, 0);
    assert.match(invalidShape.error ?? "", /字符串数组/);

    assert.equal(parseEnabledModelsConfig({}).size, 0);
    assert.equal(parseEnabledModelsConfig([]).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseEnabledModelsConfig normalizes ids and deduplicates entries", () => {
  const parsed = parseEnabledModelsConfig({
    enabledModels: [" deepseek-flash ", "ustc/qwen-flash", "deepseek-flash", "", null, 42],
  });
  assert.deepEqual([...parsed].sort(), ["deepseek-flash", "qwen-flash"]);
  assert.equal(modelIdEnabled(parsed, "qwen-flash"), true);
  assert.equal(modelIdEnabled(parsed, "ustc/qwen-flash"), true);
  assert.equal(modelIdEnabled(parsed, "glm-5.3-flash"), false);

  const legacyKey = parseEnabledModelsConfig({ enabled: ["qwen-chat"] });
  assert.deepEqual([...legacyKey], ["qwen-chat"]);
});

test("saveEnabledModelsConfig writes sorted config and filters models by enabled set", () => {
  const dir = mkdtempSync(join(tmpdir(), "ustc-models-config-"));
  try {
    const path = saveEnabledModelsConfig(dir, ["ustc/qwen-flash", "deepseek-flash", "deepseek-flash"]);
    assert.equal(path, join(dir, USTC_MODELS_CONFIG_FILENAME));
    assert.equal(readFileSync(path, "utf8"), formatEnabledModelsConfig(["qwen-flash", "deepseek-flash"]));
    const loaded = loadEnabledModelsConfig(dir);
    assert.equal(loaded.error, undefined);
    assert.deepEqual([...loaded.enabledIds].sort(), ["deepseek-flash", "qwen-flash"]);

    const models = [{ id: "deepseek-flash" }, { id: "qwen-flash" }, { id: "glm-5.3-flash" }];
    assert.deepEqual(filterModelsByEnabled(models, new Set()).map((model) => model.id), []);
    assert.deepEqual(
      filterModelsByEnabled(models, loaded.enabledIds).map((model) => model.id),
      ["deepseek-flash", "qwen-flash"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
