/**
 * The models the web offers when the server's list is not there, and the names that are no longer offered.
 * Same content as PROVIDER_MODELS (packages/api/src/services/ai-client.ts) and RETIRED_MODELS
 * (packages/api/src/lib/retired-models.ts); packages/api/src/lib/__tests__/retired-models.test.ts compares them.
 */
export const OFFERED_MODELS = {
  ANTHROPIC:  ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
  OPENAI:     ["gpt-6-sol", "gpt-6-luna"],
  GOOGLE:     ["gemini-3.5-flash-lite", "gemini-helium", "gemini-4-neon"],
  MISTRAL:    ["mistral-small-latest", "mistral-large-4-0"],
  GROQ:       ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  OPENROUTER: ["openai/gpt-6-sol", "openai/gpt-6-luna", "anthropic/claude-sonnet-5.5", "google/gemini-3.5-flash-lite", "meta-llama/llama-3.3-70b-instruct"],
  DEEPSEEK:   ["deepseek-flash", "deepseek-v4-pro"],
  KIMI:       ["kimi-k3.1-pro", "kimi-k3"],
  QWEN:       ["qwen4-max", "qwen3.8-max", "qwen3.8-flash"],
  CEREBRAS:   ["gpt-oss-120b"],
  ZHIPU:      ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash", "glm-4.7", "glm-4.6"],
  OLLAMA:     ["gemma3:4b", "gemma3:12b", "gemma3:27b", "llama3.2:3b", "llama3.3:70b", "qwen2.5:14b", "qwen2.5-coder:14b", "deepseek-r1:8b", "phi3:14b"],
  LMSTUDIO:   ["google/gemma-3-4b-it", "google/gemma-3-12b-it", "meta-llama/llama-3.2-3b-instruct", "qwen/qwen2.5-14b-instruct"],
  CUSTOM:     [],
} satisfies Record<string, string[]>;

export const RETIRED_MODELS: Record<string, readonly string[]> = {
  ANTHROPIC: [
    "claude-sonnet-4-5", "claude-sonnet-4-5-20250929", "claude-sonnet-4-20250514", "claude-sonnet-4-0",
    "claude-opus-4-5", "claude-opus-4-5-20251101", "claude-opus-4-1", "claude-opus-4-1-20250805",
    "claude-opus-4-20250514", "claude-opus-4-0", "claude-3-7-sonnet-20250219", "claude-3-5-sonnet-20241022",
    "claude-3-5-haiku-20241022", "claude-3-opus-20240229", "claude-3-haiku-20240307",
  ],
  OPENAI: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "gpt-4", "gpt-3.5-turbo", "o1", "o1-mini"],
  GOOGLE: ["gemini-1.5-pro", "gemini-1.5-flash", "gemini-pro"],
  MISTRAL: ["mistral-large-latest", "mistral-medium-latest", "open-mistral-7b"],
  GROQ: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "mixtral-8x7b-32768"],
  OPENROUTER: ["openai/gpt-4o", "anthropic/claude-sonnet-4-5", "google/gemini-pro-1.5"],
  DEEPSEEK: ["deepseek-chat", "deepseek-reasoner", "deepseek-coder"],
  KIMI: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k", "moonshot-v1-auto"],
  QWEN: ["qwen-max", "qwen-plus", "qwen-turbo", "qwen-long", "qwen2.5-72b-instruct", "qwen2.5-32b-instruct"],
  CEREBRAS: ["glm-4.7"],
};

/** Names an agent can take, for the field on the agent's card. The cloud ones first, then the small local ones. */
export const AGENT_MODEL_NAMES: readonly string[] = [
  ...Object.entries(OFFERED_MODELS).filter(([id]) => !["OLLAMA", "LMSTUDIO", "CUSTOM", "OPENROUTER"].includes(id)).flatMap(([, names]) => names),
  "gemma3:4b", "gemma3:12b",
].filter((name, i, all) => all.indexOf(name) === i);

/** Without a provider (an agent stores only the name) a name counts as long as no provider offers it. */
export function isRetiredModel(model: string | null | undefined, provider?: string): boolean {
  const name = model?.trim().toLowerCase();
  if (!name) return false;
  if (provider) return RETIRED_MODELS[provider]?.includes(name) ?? false;
  return Object.values(RETIRED_MODELS).some((names) => names.includes(name)) && !Object.values<string[]>(OFFERED_MODELS).some((names) => names.includes(name));
}
