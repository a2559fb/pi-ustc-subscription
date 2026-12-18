// 自动生成：scripts/update-catalog.mjs（数据源 https://llm.ustc.edu.cn/api/models/public）
// 生成时间：2026-12-18T14:54:50.390Z
// 元数据 + 平台额度系数（自定义代币，不是货币）；第一方美元价目见 src/first-party-prices.ts。

export interface CatalogSnapshotEntry {
  litellm_model_name: string;
  display_name: string | null;
  mode: string | null;
  status: string | null;
  is_visible: boolean | null;
  context_window: number | null;
  supplier_unit_name: string | null;
  quota_input: number | null;
  quota_output: number | null;
  quota_cache_read: number | null;
  quota_cache_write: number | null;
}

export const OFFICIAL_CATALOG_SNAPSHOT: CatalogSnapshotEntry[] = [
  {
    "litellm_model_name": "decision",
    "display_name": "d3-turbo",
    "mode": "decisions",
    "status": "published",
    "is_visible": true,
    "context_window": null,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": null,
    "quota_cache_read": 1,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "deepseek-flash-1",
    "display_name": "deepseekV4.1-fp8fp4-763BA8BI16BO-1M",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": null,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 2,
    "quota_output": 2,
    "quota_cache_read": 0.2,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "deepseek-flash",
    "display_name": "deepseekV4.1-fp8fp4-763BA8BI16BO-1M",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 1000000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 2,
    "quota_output": 2,
    "quota_cache_read": 0.2,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "deepseek-flash-3",
    "display_name": "deepseekV4.1-fp8fp4-763BA8BI16BO-1M",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": null,
    "supplier_unit_name": "海光信息技术股份有限公司",
    "quota_input": 2,
    "quota_output": 2,
    "quota_cache_read": 0.2,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "deepseek-flash-2",
    "display_name": "deepseekV4.1-w8a8-763BA8BI16BO-1M",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 1000000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 2,
    "quota_output": 2,
    "quota_cache_read": 0.2,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "glm-5.3-flash",
    "display_name": "glm5.3-flash-fp8-321BA18B-1M",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 1000000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 4,
    "quota_output": 4,
    "quota_cache_read": 0.4,
    "quota_cache_write": 0.4
  },
  {
    "litellm_model_name": "qwen-chat",
    "display_name": "qwen3.8-bf16-27B-256K-快速模式",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 262000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "qwen-reasoner",
    "display_name": "qwen3.8-bf16-27B-256K-深度思考",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 262000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "qwen3.8-flash-next-2",
    "display_name": "qwen3.8-fp8-125BA6B-256K",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 262000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "qwen3.8-flash-next",
    "display_name": "qwen3.8-fp8-125BA6B-256K",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 262000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "qwen3-embedding",
    "display_name": "qwen3-BF16-8B-40K-Embedding",
    "mode": "embedding",
    "status": "published",
    "is_visible": true,
    "context_window": 40000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0.1
  },
  {
    "litellm_model_name": "qwen3-reranker",
    "display_name": "qwen3-BF16-8B-40K-Reranker",
    "mode": "rerank",
    "status": "published",
    "is_visible": true,
    "context_window": 40000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0.1
  },
  {
    "litellm_model_name": "qwen-flash",
    "display_name": "qwen4-BF16-35B-A3B-1M",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 1048576,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "qwen-image-2.1",
    "display_name": "qwen-image-2.1-BF16-7B-ImageGen",
    "mode": "image",
    "status": "published",
    "is_visible": true,
    "context_window": 40000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": null,
    "quota_output": null,
    "quota_cache_read": 0,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "smart/default",
    "display_name": "smart/default",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 262000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": null,
    "quota_output": null,
    "quota_cache_read": 0,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "smart/reasoning",
    "display_name": "smart/reasoning",
    "mode": "chat",
    "status": "published",
    "is_visible": true,
    "context_window": 262000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": null,
    "quota_output": null,
    "quota_cache_read": 0,
    "quota_cache_write": 0
  },
  {
    "litellm_model_name": "unlimited-ocr",
    "display_name": "unlimitedOCR-BF16-3B-32K",
    "mode": "ocr",
    "status": "published",
    "is_visible": true,
    "context_window": 32000,
    "supplier_unit_name": "网络信息中心",
    "quota_input": 1,
    "quota_output": 1,
    "quota_cache_read": 0.1,
    "quota_cache_write": 0.1
  }
];
