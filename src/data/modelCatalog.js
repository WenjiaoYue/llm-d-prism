// Shared static model catalog data, used by the Model Market page and
// (read-only, for type lookup) the Model Cache page. This is a frontend-only
// catalog -- there is no backend "model market" API, so both pages import
// this same array rather than duplicating it.

export const MODELS = [
    { id: 'qwen3-0.6b', repository: 'Qwen/Qwen3-0.6B', name: 'Qwen3 0.6B', family: 'Qwen3', parameters: '0.6B', sizeGiB: 1.2, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'qwen3-8b', repository: 'Qwen/Qwen3-8B', name: 'Qwen3 8B', family: 'Qwen3', parameters: '8B', sizeGiB: 16, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'qwen3-32b', repository: 'Qwen/Qwen3-32B', name: 'Qwen3 32B', family: 'Qwen3', parameters: '32B', sizeGiB: 64, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'llama-3.1-8b', repository: 'meta-llama/Llama-3.1-8B-Instruct', name: 'Llama 3.1 8B', family: 'Meta Llama', parameters: '8B', sizeGiB: 16, type: 'Text generation', context: '128K', category: 'Text', vllmSupported: true },
    { id: 'llama-3.3-70b', repository: 'meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B', family: 'Meta Llama', parameters: '70B', sizeGiB: 140, type: 'Text generation', context: '128K', category: 'Text', vllmSupported: true },
    { id: 'mistral-small-24b', repository: 'mistralai/Mistral-Small-24B-Instruct-2501', name: 'Mistral Small 24B', family: 'Mistral', parameters: '24B', sizeGiB: 48, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'gemma-3-27b', repository: 'google/gemma-3-27b-it', name: 'Gemma 3 27B', family: 'Google Gemma', parameters: '27B', sizeGiB: 54, type: 'Vision language', context: '128K', category: 'Vision', vllmSupported: true },
    { id: 'phi-4', repository: 'microsoft/phi-4', name: 'Phi-4 14B', family: 'Microsoft Phi', parameters: '14B', sizeGiB: 28, type: 'Text generation', context: '16K', category: 'Text', vllmSupported: true },
    { id: 'qwen2.5-vl-7b', repository: 'Qwen/Qwen2.5-VL-7B-Instruct', name: 'Qwen2.5-VL 7B', family: 'Qwen Vision', parameters: '7B', sizeGiB: 14, type: 'Vision language', context: '32K', category: 'Vision', vllmSupported: true },
    { id: 'deepseek-r1-7b', repository: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B', name: 'DeepSeek-R1 7B', family: 'DeepSeek R1', parameters: '7B', sizeGiB: 14, type: 'Reasoning', context: '128K', category: 'Reasoning', vllmSupported: true },
    { id: 'deepseek-r1-32b', repository: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-32B', name: 'DeepSeek-R1 32B', family: 'DeepSeek R1', parameters: '32B', sizeGiB: 64, type: 'Reasoning', context: '128K', category: 'Reasoning', vllmSupported: true },
    { id: 'deepseek-v3-671b', repository: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3 671B', family: 'DeepSeek V3', parameters: '671B / 37B active', sizeGiB: 670, type: 'Mixture of experts', context: '128K', category: 'Reasoning', vllmSupported: true },
    { id: 'qwen3-embedding-0.6b', repository: 'Qwen/Qwen3-Embedding-0.6B', name: 'Qwen3 Embedding 0.6B', family: 'Qwen Embedding', parameters: '0.6B', sizeGiB: 1.2, type: 'Text encoder', context: '32K', category: 'Encoder', vllmSupported: true },
    { id: 'bge-m3', repository: 'BAAI/bge-m3', name: 'BGE-M3', family: 'BAAI', parameters: '568M', sizeGiB: 1.1, type: 'Text encoder', context: '8K', category: 'Encoder', vllmSupported: true },
    { id: 'qwen3-reranker-0.6b', repository: 'Qwen/Qwen3-Reranker-0.6B', name: 'Qwen3 Reranker 0.6B', family: 'Qwen Reranker', parameters: '0.6B', sizeGiB: 1.2, type: 'Rerank', context: '32K', category: 'Rerank', vllmSupported: true },
    { id: 'bge-reranker-v2-m3', repository: 'BAAI/bge-reranker-v2-m3', name: 'BGE Reranker v2-m3', family: 'BAAI', parameters: '568M', sizeGiB: 1.1, type: 'Rerank', context: '8K', category: 'Rerank', vllmSupported: true },
    { id: 'sdxl-base-1.0', repository: 'stabilityai/stable-diffusion-xl-base-1.0', name: 'Stable Diffusion XL', family: 'Stability AI', parameters: '3.5B', sizeGiB: 7, type: 'Text to image', context: 'N/A', category: 'Image generation', runtime: 'Diffusers' },
    { id: 'flux.1-schnell', repository: 'black-forest-labs/FLUX.1-schnell', name: 'FLUX.1 Schnell', family: 'Black Forest Labs', parameters: '12B', sizeGiB: 24, type: 'Text to image', context: 'N/A', category: 'Image generation', runtime: 'Diffusers' },
    { id: 'kokoro-82m', repository: 'hexgrad/Kokoro-82M', name: 'Kokoro 82M', family: 'Kokoro', parameters: '82M', sizeGiB: 0.2, type: 'Text to speech', context: 'N/A', category: 'Speech', runtime: 'Kokoro' },
    { id: 'whisper-large-v3-turbo', repository: 'openai/whisper-large-v3-turbo', name: 'Whisper Large v3 Turbo', family: 'OpenAI Whisper', parameters: '809M', sizeGiB: 1.6, type: 'Speech to text', context: 'N/A', category: 'Speech', runtime: 'Transformers' },
    { id: 'clip-vit-large-patch14', repository: 'openai/clip-vit-large-patch14', name: 'CLIP ViT-L/14', family: 'OpenAI CLIP', parameters: '428M', sizeGiB: 0.9, type: 'Image encoder', context: 'N/A', category: 'Image encoder', runtime: 'Transformers' },
    { id: 'sdxl-vae-fp16-fix', repository: 'madebyollin/sdxl-vae-fp16-fix', name: 'SDXL VAE FP16', family: 'Stability AI', parameters: '83M', sizeGiB: 0.2, type: 'VAE', context: 'N/A', category: 'VAE', runtime: 'Diffusers' },
];

export const CATEGORIES = ['All', ...new Set(MODELS.map((model) => model.category))];

// Strip a HuggingFace revision suffix ("org/repo@revision" -> "org/repo") and
// normalize case so lookups are forgiving about how the repo id was typed.
function normalizeRepository(repository) {
    return String(repository || '').split('@')[0].trim().toLowerCase();
}

const MODELS_BY_REPOSITORY = new Map(MODELS.map((model) => [normalizeRepository(model.repository), model]));
const MODELS_BY_ID = new Map(MODELS.map((model) => [model.id, model]));

// Look up a catalog entry by HuggingFace repository id (or model-catalog id
// as a fallback). Returns undefined when the model isn't in the catalog.
export function findModelByRepository(repository) {
    if (!repository) return undefined;
    return MODELS_BY_REPOSITORY.get(normalizeRepository(repository)) || MODELS_BY_ID.get(repository);
}
