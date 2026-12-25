/**
 * Model names that were offered here once and are not offered any more, because their provider has ended them or has
 * announced the end (each provider's own model pages, read 2026-12-25). A name in this list:
 *   - is still known to belong to its provider, so a stored choice is never swapped in silence;
 *   - keeps its price in lib/modelPricing.ts, so old runs stay readable;
 *   - is still sent when a person has it stored, because the provider alone knows its last day. When the provider
 *     refuses it, the run ends with `retiredModelMessage` and not with a bare status.
 * The web has the same list in packages/ui/lib/model-lists.ts; retired-models.test.ts compares the two.
 */
import type { AIProviderType } from "../services/ai-client";

export const RETIRED_MODELS: Partial<Record<AIProviderType, readonly string[]>> = {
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

/**
 * The model of an agent for which nobody named one. Written with every new row, because the column default of
 * agents.model is a name that its provider has ended.
 */
export const NEW_AGENT_MODEL = "claude-sonnet-5-5";

export function isRetiredModel(provider: string, model: string): boolean {
  const names = Object.hasOwn(RETIRED_MODELS, provider) ? RETIRED_MODELS[provider as AIProviderType] : undefined;
  return names?.includes(model.trim().toLowerCase()) ?? false;
}

export const retiredModelMessage = (provider: string, model: string): string =>
  `The model "${model.trim()}" is no longer offered by ${provider}. Choose another model in Settings → AI Provider or on the agent.`;

/**
 * Does this refusal say that the model itself is gone? A wrong address, a rule of the account or something the model
 * cannot do (tools) is another fault and must stay what it is.
 */
export const refusesTheModel = (status: number, body: string): boolean =>
  status === 410 || ((status === 404 || status === 400) && /model/i.test(body) && (
    /not[ _]?(?:exist|found|available)|no longer|decommission|deprecat|retired|invalid model|unknown model/i.test(body) ||
    (/model[^\n]{0,80}not supported/i.test(body) && !/tool|function/i.test(body))));
