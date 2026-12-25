/**
 * 用户手动开启的模型配置。
 *
 * 默认（配置文件不存在、为空或格式无效）所有模型都关闭；
 * 只有显式列在 `enabledModels` 中的模型才会出现在 Pi 的可用模型列表并允许调用。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const USTC_MODELS_CONFIG_FILENAME = "ustc-models.json";

export interface LoadEnabledModelsResult {
  enabledIds: Set<string>;
  path: string;
  error?: string;
}

/** 接受裸模型 ID 或 `ustc/<id>`，去掉首尾空白并统一为裸 ID。 */
export function normalizeModelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let id = value.trim();
  if (id === "") return null;
  if (id.startsWith("ustc/")) id = id.slice("ustc/".length).trim();
  return id === "" ? null : id;
}

/**
 * 解析配置对象。缺少字段或格式无效时返回空集合（失败关闭），
 * 列表中非字符串/空白项会被跳过，重复项去重。
 */
export function parseEnabledModelsConfig(document: unknown): Set<string> {
  const result = new Set<string>();
  if (!document || typeof document !== "object" || Array.isArray(document)) return result;
  const record = document as Record<string, unknown>;
  const raw = record.enabledModels ?? record.enabled;
  if (!Array.isArray(raw)) return result;
  for (const item of raw) {
    const id = normalizeModelId(item);
    if (id) result.add(id);
  }
  return result;
}

export function formatEnabledModelsConfig(ids: Iterable<string>): string {
  const normalized = new Set<string>();
  for (const id of ids) {
    const normalizedId = normalizeModelId(id);
    if (normalizedId) normalized.add(normalizedId);
  }
  const enabledModels = [...normalized].sort((a, b) => a.localeCompare(b));
  return `${JSON.stringify({ enabledModels }, null, 2)}\n`;
}

export function loadEnabledModelsConfig(agentDir: string): LoadEnabledModelsResult {
  const path = join(agentDir, USTC_MODELS_CONFIG_FILENAME);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { enabledIds: new Set(), path };
    }
    return {
      enabledIds: new Set(),
      path,
      error: `无法读取模型开关配置 ${path}：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { enabledIds: new Set(), path, error: `模型开关配置不是合法 JSON：${path}` };
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return { enabledIds: new Set(), path, error: `模型开关配置格式无效：${path}` };
  }
  const record = document as Record<string, unknown>;
  const raw = record.enabledModels ?? record.enabled;
  if (raw !== undefined && !Array.isArray(raw)) {
    return {
      enabledIds: new Set(),
      path,
      error: `模型开关配置的 enabledModels 必须是字符串数组：${path}`,
    };
  }
  return { enabledIds: parseEnabledModelsConfig(document), path };
}

/** 原子写入配置文件，避免中途退出留下半个 JSON。 */
export function saveEnabledModelsConfig(agentDir: string, ids: Iterable<string>): string {
  const path = join(agentDir, USTC_MODELS_CONFIG_FILENAME);
  mkdirSync(agentDir, { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, formatEnabledModelsConfig(ids), "utf8");
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* 临时文件可能尚未创建 */
    }
    throw error;
  }
  return path;
}

export function modelIdEnabled(enabledIds: ReadonlySet<string>, modelId: string): boolean {
  const id = normalizeModelId(modelId);
  return id !== null && enabledIds.has(id);
}

export function filterModelsByEnabled<T extends { id: string }>(
  models: readonly T[],
  enabledIds: ReadonlySet<string>,
): T[] {
  if (enabledIds.size === 0) return [];
  return models.filter((model) => modelIdEnabled(enabledIds, model.id));
}
