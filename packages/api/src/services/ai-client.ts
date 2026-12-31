import { attachedWords, type Picture } from "../modules/agent/sight";
import { teamDispatch } from "./team-model-policy";
import { refuseStoppedWork } from "../modules/governance/stopped-work";
import { assertMemberPayerConfig, currentMemberPayer } from "../lib/member-key-scope";
import { consumeSingleSend, markWire, unmarkWire, type SingleSend } from "../lib/single-send";
import { answeredUnlisted, reportedModel } from "../lib/modelPricing";
import { isRetiredModel, isRetiredRefusal, refusesTheModel, RETIRED_MODELS, retiredModelMessage } from "../lib/retired-models";
import { modelText } from "../lib/model-text";
/**
 * Unified AI Client — routes to the correct provider based on tenant config.
 *
 * Supported providers:
 *   ANTHROPIC   — @anthropic-ai/sdk
 *   OPENAI      — fetch → api.openai.com (Chat Completions)
 *   GOOGLE      — fetch → generativelanguage.googleapis.com (Gemini)
 *   MISTRAL     — fetch → api.mistral.ai (OpenAI-compatible)
 *   GROQ        — fetch → api.groq.com (OpenAI-compatible)
 *   OPENROUTER  — fetch → openrouter.ai (OpenAI-compatible)
 *   OLLAMA      — fetch → user-supplied URL (default localhost:11434/v1) — local Gemma/Llama
 *   LMSTUDIO    — fetch → user-supplied URL (default localhost:1234/v1)  — LM Studio server
 *   CUSTOM      — fetch → user-supplied URL — any OpenAI-compatible endpoint (LiteLLM, Together, vLLM, etc)
 *
 * The last three are "local-first" — they don't require an API key and
 * the user controls the endpoint. Cost = $0 (own hardware) and full
 * data privacy. The `apiKey` field is optional for these (some local
 * setups still want a token for auth).
 */

import Anthropic from "@anthropic-ai/sdk";
import { assertReasoningEffortSupported, type ReasoningEffort } from "./reasoning-effort";
import type { MessageParam, Tool } from "@anthropic-ai/sdk/resources/messages";
import { logger } from "../lib/logger";
import { encryptForTenant, decryptForTenant } from "../lib/encryption";
import { bindSdkRequest } from "../lib/egress-guard";
import { isDeniedBeforeSend, isEgressRuleDenial } from "../lib/egress-rules";
import { safeExternalFetch, SsrfError } from "../lib/ssrf";
import { env } from "../config/env";

// ─── Types ────────────────────────────────────────────────

export type AIProviderType =
  | "ANTHROPIC"
  | "OPENAI"
  | "GOOGLE"
  | "MISTRAL"
  | "GROQ"
  | "OPENROUTER"
  | "DEEPSEEK"
  | "KIMI"
  | "QWEN"
  | "CEREBRAS"
  | "ZHIPU"
  | "OLLAMA"
  | "LMSTUDIO"
  | "CUSTOM";

/** Providers that only require a base URL (no API key). */
export const LOCAL_PROVIDERS: ReadonlySet<AIProviderType> = new Set(["OLLAMA", "LMSTUDIO", "CUSTOM"]);

export interface AIClientConfig {
  provider: AIProviderType;
  model: string;
  /**
   * Immediate key for process-owned/static configs. Stored tenant credentials
   * use a non-secret marker here so existing truthiness guards remain valid.
   */
  apiKey: string;
  /** Resolve a stored tenant credential only at the validated transport sink. */
  getApiKey?: () => string;
  /** Override base URL (used by OLLAMA / LMSTUDIO / CUSTOM, optional for OPENAI proxies). */
  baseUrl?: string;
}

/**
 * Normalized tool definition (E2/T3). One shape for every provider —
 * translated at call time into the provider's native wire format:
 *   OpenAI-compatible → `{ type:"function", function:{ name, description, parameters } }`
 *   Google Gemini     → `{ functionDeclarations:[{ name, description, parameters }] }`
 *   Anthropic         → `{ name, description, input_schema }`
 * `parameters` is a JSON Schema object — the exact shape the agent tool
 * registry already stores (registry.ts `ToolDefinition.inputSchema`).
 */
export interface ChatToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Normalized tool invocation requested by the model. `argumentsJson` is the
 * raw JSON string — callers parse it (and validate through the registry's
 * Zod schema) before executing anything. */
export interface ChatToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  carry?: ReasoningCarry;
}

/**
 * What a reasoning model wants back with its own tool calls in the next request. It sits on the call, so it lives and
 * is stored with the transcript. It is opaque: never shown, never read here, and sent only to the model it came from.
 */
export interface ReasoningCarry {
  /** `PROVIDER/model` that wrote it. */
  by: string;
  /** Gemini: the signature of this call's part. */
  signature?: string;
  /** Gemini gave the call its id; its response has to name it. */
  ownId?: true;
  /** Chat Completions: field of this call (`extra_content`, the way of Google's compatible address). */
  extra?: Record<string, unknown>;
  /** Chat Completions: reasoning fields of the whole assistant message, on its first call only. */
  message?: Record<string, unknown>;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** role:"tool" only — id of the ChatToolCall this message answers. */
  toolCallId?: string;
  /** A tool result only, never sent: the platform did not start this action (modules/agent/action-refused.ts). */
  refused?: "refused" | "later";
  /** role:"tool" only: a picture for this one request (agent/sight.ts). Written as JSON it is only its hash, size and fixed words. */
  image?: Picture;
  /** role:"assistant" only — tool calls the model requested in that turn. */
  toolCalls?: ChatToolCall[];
}

/** Normalized stop reason across providers. */
/** "refused": the provider held the answer back (safety and similar rules). */
export type ChatStopReason = "stop" | "tool_calls" | "length" | "refused" | "unknown";

export interface ChatCompletionResult {
  /** Exact catalog id from the wire only. Never use configured fallback for attribution. */
  reportedModel?: string;
  /** The wire named another model that the catalog does not list: `model` is then only what was asked for. */
  answeredUnlisted?: true;
  content: string;
  inputTokens: number;
  outputTokens: number;
  /** Parts of `inputTokens` the provider wrote to or read from its prompt cache; set only when it reported them. */
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  /** BRA-209: at least one count was absent. Keep the existing numeric defaults for pricing. */
  usageIncomplete?: true;
  model: string;
  provider: AIProviderType;
  /** Tool invocations requested by the model (normalized). Set only when non-empty. */
  toolCalls?: ChatToolCall[];
  stopReason?: ChatStopReason;
  /** How tools reached the model. "native" = provider function-calling;
   * "prompt-fallback" is set by the agent loop (T4) when it downgrades. */
  toolUseMode?: "native" | "prompt-fallback";
}

export interface ChatCompletionOptions {
  /** Recheck a resumed step after transport backoff, before another wire request. */
  assertResumeClaim?: () => Promise<void>;
  reasoningEffort?: ReasoningEffort;
  /** MAL-11 w: tenant the caller already acts for. A queue worker has no request tenant, so the team policy needs it. */
  tenantId?: string;
  /** ONY-05: the company this call is for, when it belongs to no run; false = a run, which has its own stop gate. */
  stopScope?: { companyId?: string } | false;
  /** MAL-01: single-use capability (lib/single-send). One wire request, no transport retries. */
  singleSend?: SingleSend;
  /** Normalized tool definitions. When the provider/model cannot do native
   * function-calling, chatCompletion throws ToolsUnsupportedError — the
   * agent loop catches it and downgrades to prompt-embedding (T4). */
  tools?: ChatToolDef[];
}

/**
 * Thrown when native tool-use cannot be used for this provider/model —
 * either pre-flight (TOOL_INCAPABLE_MODEL_PREFIXES match, or the provider
 * was removed from the NATIVE_TOOLUSE_PROVIDERS kill-switch) or at runtime
 * (provider rejected the `tools` payload with a 400). Callers downgrade to
 * the legacy prompt-embedding path on this error; it must NOT trigger
 * cross-provider failover (same model would fail again elsewhere too).
 */
export class ToolsUnsupportedError extends Error {
  readonly provider: AIProviderType;
  readonly model: string;
  constructor(provider: AIProviderType, model: string, _detail?: string) {
    super(`${provider} model "${model}" cannot use native tool-calling`);
    this.name = "ToolsUnsupportedError";
    this.provider = provider;
    this.model = model;
  }
}

/** Structured provider failure that preserves retry classification without
 * retaining an upstream response body, URL, credential or internal address. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly provider: AIProviderType;
  readonly model: string;

  /** `body` is only looked at, never kept. */
  constructor(provider: AIProviderType, model: string, status: number, body = "") {
    super(isRetiredModel(provider, model) && refusesTheModel(status, body)
      ? retiredModelMessage(provider, model) : `${provider} API error ${status}`);
    this.name = "ProviderHttpError";
    this.provider = provider;
    this.model = model;
    this.status = status;
  }
}

class ProviderCredentialError extends Error {
  readonly status = 401;
  constructor(provider: AIProviderType) {
    super(`${provider} tenant credential is unavailable`);
    this.name = "ProviderCredentialError";
  }
}

export const TENANT_CREDENTIAL_MARKER = "[tenant-credential]";

function clientApiKey(config: AIClientConfig): string {
  return config.getApiKey ? config.getApiKey() : config.apiKey;
}

function providerStatus(err: unknown, fallback = 502): number {
  if (err && typeof err === "object") {
    const candidate = err as { status?: unknown; statusCode?: unknown };
    if (typeof candidate.status === "number") return candidate.status;
    if (typeof candidate.statusCode === "number") return candidate.statusCode;
  }
  return fallback;
}

export function createTenantApiKeyResolver(
  encryptedApiKey: string,
  tenantId: string,
  provider: AIProviderType,
  localProvider: boolean,
): () => string {
  let settled = false;
  let value = "";
  let failure: ProviderCredentialError | undefined;

  return () => {
    if (failure) throw failure;
    if (settled) return value;
    settled = true;
    try {
      value = decryptForTenant(encryptedApiKey, tenantId).trim();
      if (!localProvider && !value) throw new Error("empty credential");
      return value;
    } catch {
      logger.warn(
        { tenantId, provider, reason: "tenant_credential_decrypt_failed" },
        "Tenant AI credential could not be decrypted",
      );
      if (localProvider) return "";
      failure = new ProviderCredentialError(provider);
      throw failure;
    }
  };
}

// ─── Provider model defaults ──────────────────────────────

export const PROVIDER_DEFAULT_MODELS: Record<AIProviderType, string> = {
  ANTHROPIC:  "claude-sonnet-5-5",
  OPENAI:     "gpt-6-sol",
  GOOGLE:     "gemini-3.5-flash-lite",
  MISTRAL:    "mistral-small-latest",
  GROQ:       "openai/gpt-oss-120b",
  OPENROUTER: "openai/gpt-6-sol",
  DEEPSEEK:   "deepseek-flash",
  KIMI:       "kimi-k3.1-pro",
  QWEN:       "qwen4-max",
  CEREBRAS:   "gpt-oss-120b",
  ZHIPU:      "glm-4.7-flash",
  // Local-first defaults — Gemma 3 4B is the sweet spot for 16GB MacBooks
  // (runs at ~30 tok/s, ~3GB RAM footprint, beats Llama 3.2 3B on agents).
  OLLAMA:     "gemma3:4b",
  LMSTUDIO:   "google/gemma-3-4b-it",
  // A name for an endpoint whose owner named none; most of them stand in for this provider.
  CUSTOM:     "gpt-6-sol",
};

// The offered models, from each provider's own model pages (read 2026-12-25). A name that leaves this list goes to
// lib/retired-models.ts. packages/ui/lib/model-lists.ts holds the same list; retired-models.test.ts compares them.
//
// Local provider model lists are *suggestions* — the actual catalogue is
// whatever the user has pulled into their Ollama/LM Studio instance. The
// UI lets them type any tag.
export const PROVIDER_MODELS: Record<AIProviderType, string[]> = {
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
};

// ─── Model resolution hierarchy (E2/T4 — plan §2.4, F-020) ─

/** Strip Anthropic-style date suffixes so catalogue entries become family
 * prefixes (`claude-sonnet-4-20250514` → `claude-sonnet-4`). */
function modelFamily(entry: string): string {
  return entry.toLowerCase().replace(/-\d{8}$/, "");
}

/**
 * Offered here from the beginning and still offered. With RETIRED_MODELS these are the names that a local server or a
 * person's own endpoint is not asked for. The newer ones are not among them: such a server may well have them.
 */
const OFFERED_FROM_THE_START: readonly string[] = [
  "mistral-small-latest", "meta-llama/llama-3.3-70b-instruct", "gpt-oss-120b",
  "glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash", "glm-4.7", "glm-4.6",
];

/** Offered now or once: which provider a name belongs to does not change when it is no longer offered. */
const knownModels = (provider: AIProviderType): string[] => [...PROVIDER_MODELS[provider], ...(RETIRED_MODELS[provider] ?? [])];

/**
 * Is `model` plausibly served by `provider`?
 *
 *   Cloud providers — prefix match against the PROVIDER_MODELS catalogue and the names it held before
 *   (ANTHROPIC additionally accepts any `claude-*` id: the catalogue only
 *   lists current models but older ids like claude-3-5-sonnet are still
 *   valid API models and must not be silently swapped).
 *
 *   Local providers (OLLAMA / LMSTUDIO / CUSTOM) — the catalogue is open
 *   ended (whatever the user pulled), so any tag passes EXCEPT ids that
 *   clearly belong to a cloud provider's catalogue. Without that guard the
 *   composer default `claude-sonnet-4-…` on every Agent row would be sent
 *   verbatim to Ollama and 404 on each step (plan §2.4 guard rationale).
 */
export function isModelCompatibleWithProvider(provider: AIProviderType, model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m) return false;

  if (LOCAL_PROVIDERS.has(provider)) {
    if ([...OFFERED_FROM_THE_START, ...Object.values(RETIRED_MODELS).flat()].some((e) => m.startsWith(modelFamily(e)))) return false;
    // ANTHROPIC catalogue families don't cover legacy claude ids — treat the
    // whole `claude-` namespace as cloud-only.
    if (m.startsWith("claude-")) return false;
    return true;
  }

  if (provider === "ANTHROPIC") return m.startsWith("claude-");
  // An ended name stays with its provider too, so that the run ends with the sentence and not on another model.
  return isRetiredModel(provider, m) || knownModels(provider).some((e) => m.startsWith(modelFamily(e)));
}

/**
 * Model selection hierarchy (plan §2.4 / F-020):
 *   1. Agent.model — when catalogue-compatible with the RESOLVED provider,
 *   2. tenant UserAIConfig.model,
 *   3. PROVIDER_DEFAULT_MODELS[provider].
 * Incompatible agent models downgrade predictably with a log line instead
 * of a silent 400 from the provider (the composer default is claude-*, so
 * every non-Anthropic tenant would otherwise fail on each step).
 */
export function resolveModelForProvider(
  provider: AIProviderType,
  agentModel?: string | null,
  tenantModel?: string | null,
): string {
  const agent = agentModel?.trim();
  if (agent) {
    if (isModelCompatibleWithProvider(provider, agent)) return agent;
    logger.info(
      { provider, agentModel: agent, tenantModel: tenantModel?.trim() || undefined },
      "Agent.model incompatible with resolved provider — falling back to tenant/default model",
    );
  }
  const tenant = tenantModel?.trim();
  if (tenant) return tenant;
  return PROVIDER_DEFAULT_MODELS[provider];
}

// ─── Native tool-use capability (E2/T3) ───────────────────

/**
 * Model-prefix catalogue of KNOWN native function-calling support
 * (lowercased startsWith match). Advisory: consumed by the Settings UI /
 * smoke matrix / T4 loop to pick sane defaults. The runtime gate is
 * deny-based — see TOOL_INCAPABLE_MODEL_PREFIXES and supportsNativeToolUse —
 * because an allow-only gate would wrongly block brand-new capable models.
 */
export const TOOL_CAPABLE_MODEL_PREFIXES: Record<AIProviderType, string[]> = {
  ANTHROPIC:  ["claude-"],
  OPENAI:     ["gpt-6-sol", "gpt-6-luna", "gpt-4", "gpt-3.5-turbo", "o1", "o3"],
  GOOGLE:     ["gemini-"],
  MISTRAL:    ["mistral-large", "mistral-medium", "mistral-small", "codestral"],
  GROQ:       ["openai/gpt-oss", "llama-3.1-", "llama-3.3-", "mixtral-", "qwen"],
  OPENROUTER: [],   // passthrough — capability belongs to the routed model
  DEEPSEEK:   ["deepseek-flash", "deepseek-v4", "deepseek-chat"],
  KIMI:       ["moonshot-", "kimi-"],
  QWEN:       ["qwen4", "qwen3", "qwen-max", "qwen-plus", "qwen-turbo", "qwen2.5-"],
  CEREBRAS:   ["gpt-oss", "glm-"],
  ZHIPU:      ["glm-"],
  OLLAMA:     ["qwen2.5", "llama3.1", "llama3.2", "llama3.3", "mistral"],
  LMSTUDIO:   ["qwen/", "meta-llama/"],
  CUSTOM:     [],   // depends entirely on what sits behind the URL
};

/**
 * Models KNOWN to reject the native `tools` parameter with a 400 — checked
 * pre-flight so we never pay for a doomed request (plan §2.1). Prefix match,
 * lowercased. Kept deliberately short: unknown models attempt native
 * tool-use, and the runtime 400-"tool" → ToolsUnsupportedError catch is the
 * safety net.
 */
export const TOOL_INCAPABLE_MODEL_PREFIXES: readonly string[] = [
  "gemma",              // gemma2/gemma3 — our OLLAMA default; /v1 returns 400 "does not support tools"
  "google/gemma",       // same family, LM Studio catalogue naming
  "deepseek-reasoner",  // DeepSeek R1 endpoint — no function calling
  "deepseek-r1",        // R1 distills (Ollama / LM Studio naming)
  "o1-mini",            // OpenAI o1-mini lacks tool support (full o1 has it)
];

/** Default for the NATIVE_TOOLUSE_PROVIDERS kill-switch env: every
 * non-Anthropic provider enabled. Removing a provider from the env var
 * instantly restores the legacy prompt-embedding behavior for it (plan §2.1
 * rollback lever). */
export const DEFAULT_NATIVE_TOOLUSE_PROVIDERS =
  "OPENAI,GROQ,MISTRAL,DEEPSEEK,KIMI,QWEN,CEREBRAS,ZHIPU,OPENROUTER,GOOGLE,OLLAMA,LMSTUDIO,CUSTOM";

function nativeToolUseProviderEnabled(provider: AIProviderType): boolean {
  const raw = env.NATIVE_TOOLUSE_PROVIDERS ?? DEFAULT_NATIVE_TOOLUSE_PROVIDERS;
  return raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .includes(provider);
}

/**
 * Pre-flight gate for native function-calling.
 * ANTHROPIC is never gated — its SDK tool path predates this translation
 * layer and is the reference behavior (kill-switching it would break the
 * primary agent loop, not roll anything back).
 */
export function supportsNativeToolUse(provider: AIProviderType, model: string): boolean {
  if (provider === "ANTHROPIC") return true;
  if (!nativeToolUseProviderEnabled(provider)) return false;
  const m = model.trim().toLowerCase();
  if (TOOL_INCAPABLE_MODEL_PREFIXES.some((p) => m.startsWith(p))) return false;
  // Known-capable (TOOL_CAPABLE_MODEL_PREFIXES) or unknown → attempt native.
  // Unknown models are treated optimistically on purpose: the runtime
  // 400-"tool" ToolsUnsupportedError catch downgrades them gracefully.
  return true;
}

/** Default base URLs. ANTHROPIC + GOOGLE use SDK / dedicated REST and have
 * no chat-completions URL here. Local providers default to localhost. */
export const PROVIDER_BASE_URLS: Record<Exclude<AIProviderType, "ANTHROPIC" | "GOOGLE">, string> = {
  OPENAI:     "https://api.openai.com/v1",
  MISTRAL:    "https://api.mistral.ai/v1",
  GROQ:       "https://api.groq.com/openai/v1",
  OPENROUTER: "https://openrouter.ai/api/v1",
  DEEPSEEK:   "https://api.deepseek.com/v1",
  KIMI:       "https://api.moonshot.ai/v1",       // International endpoint; mainland: api.moonshot.cn/v1
  QWEN:       "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",  // Alibaba DashScope OpenAI-compatible
  CEREBRAS:   "https://api.cerebras.ai/v1",              // OpenAI-compatible; free tier ~1M tok/day
  ZHIPU:      "https://api.z.ai/api/paas/v4",            // Z.ai GLM; OpenAI-compatible, Flash tiers free
  OLLAMA:     "http://localhost:11434/v1",
  LMSTUDIO:   "http://localhost:1234/v1",
  CUSTOM:     "",  // user must supply
};

/** Human-friendly provider summary used by /docs and the Settings UI. */
export const PROVIDER_INFO: Record<AIProviderType, {
  label: string;
  cost: "free" | "byok-cloud" | "byok-local";
  privacy: "cloud" | "local";
  setupHint: string;
}> = {
  ANTHROPIC:  { label: "Anthropic Claude", cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at console.anthropic.com" },
  OPENAI:     { label: "OpenAI (GPT-6)", cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at platform.openai.com" },
  GOOGLE:     { label: "Google Gemini",     cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at aistudio.google.com" },
  MISTRAL:    { label: "Mistral",           cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at console.mistral.ai" },
  GROQ:       { label: "Groq (fast)", cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at console.groq.com — fastest cloud inference" },
  OPENROUTER: { label: "OpenRouter (any model)", cost: "byok-cloud", privacy: "cloud", setupHint: "openrouter.ai — single key, 100+ models" },
  DEEPSEEK:   { label: "DeepSeek", cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at platform.deepseek.com — strong reasoning at low $/M tokens" },
  KIMI:       { label: "Kimi by Moonshot",  cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at platform.kimi.ai — OpenAI-compatible" },
  QWEN:       { label: "Qwen by Alibaba",   cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at modelstudio.console.alibabacloud.com (DashScope) — strong on multilingual + Chinese" },
  CEREBRAS:   { label: "Cerebras (fast, free tier)", cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at cloud.cerebras.ai — free ~1M tokens/day; gpt-oss-120b" },
  ZHIPU:      { label: "Zhipu GLM (free Flash)", cost: "byok-cloud", privacy: "cloud", setupHint: "Get key at z.ai — GLM-4.x-Flash permanently free (text + vision); GLM-4.7/4.6 paid; OpenAI-compatible" },
  OLLAMA:     { label: "Ollama (local Gemma)",   cost: "free",       privacy: "local", setupHint: "Install ollama.com → run `ollama pull gemma3:4b` → set base URL to http://localhost:11434/v1" },
  LMSTUDIO:   { label: "LM Studio (local)",      cost: "free",       privacy: "local", setupHint: "Install lmstudio.ai → load Gemma 3 4B → start server → use http://localhost:1234/v1" },
  CUSTOM:     { label: "Custom OpenAI-compatible", cost: "byok-local", privacy: "local", setupHint: "Any OpenAI-compatible endpoint (LiteLLM, vLLM, Together, etc)" },
};

// ─── Normalized transcript projections (E2/T3) ────────────
//
// The agent loop keeps ONE canonical transcript (ChatMessage[]) and projects
// it one-way into each provider's wire format at call time — including
// Anthropic (plan §2.2 / A8 canonical-transcript ruling). One-way projection
// is what makes turn-boundary failover possible without bidirectional
// converters. Exported so the T4 unified loop reuses the same projections.

function safeParseArgs(argumentsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argumentsJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** OpenAI function-calling: normalized tools → `tools:[{type:"function",…}]`. */
export function toOpenAITools(tools: ChatToolDef[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** OpenAI function-calling: canonical transcript → Chat Completions messages.
 * Plain user/assistant messages keep the exact legacy `{role,content}` shape
 * (wire format unchanged for existing callers). */
export function toOpenAIMessages(
  systemPrompt: string,
  messages: ChatMessage[],
  to?: Pick<AIClientConfig, "provider" | "model">,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const m of messages) {
    if (m.role === "system") continue; // system prompt travels separately
    if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content });
    } else if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        // OpenAI allows null content alongside tool_calls; an empty string
        // trips some stricter shims, so normalize "" → null.
        content: m.content || null,
        ...carryFor(m.toolCalls[0], to)?.message,
        tool_calls: m.toolCalls.map((tc) => ({
          ...carryFor(tc, to)?.extra,
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.argumentsJson },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

const modelId = (config: Pick<AIClientConfig, "provider" | "model">) => `${config.provider}/${config.model}`;

/** A carry goes back only to the model that wrote it: another one cannot read it and may refuse the request. */
function carryFor(call: ChatToolCall | undefined, to?: Pick<AIClientConfig, "provider" | "model">): ReasoningCarry | undefined {
  return to && call?.carry?.by === modelId(to) ? call.carry : undefined;
}

/** Fields of the assistant message that the provider's own page asks to send back with the tool calls. */
const REPLAYED_FIELDS: Partial<Record<AIProviderType, readonly string[]>> = {
  DEEPSEEK: ["reasoning_content"],
  KIMI: ["reasoning_content"],
  CEREBRAS: ["reasoning"],
  OPENROUTER: ["reasoning_details"],
};

function withCarry(calls: ChatToolCall[], message: Record<string, any>, config: AIClientConfig): ChatToolCall[] {
  const kept = Object.fromEntries((REPLAYED_FIELDS[config.provider] ?? []).filter((f) => message[f]).map((f) => [f, message[f]]));
  // Google's compatible address puts the signature there; a person reaches it as a CUSTOM endpoint.
  const extras = new Map<string, unknown>((config.provider === "CUSTOM" && Array.isArray(message.tool_calls) ? message.tool_calls : [])
    .filter((tc: any) => tc?.id && tc.extra_content && typeof tc.extra_content === "object")
    .map((tc: any) => [tc.id, tc.extra_content]));
  return calls.map((call, i) => {
    const extra = extras.get(call.id);
    const first = i === 0 && Object.keys(kept).length > 0;
    return first || extra
      ? { ...call, carry: { by: modelId(config), ...(extra ? { extra: { extra_content: extra } } : {}), ...(first ? { message: kept } : {}) } }
      : call;
  });
}

/** The answer's text. Some reasoning models (Mistral Large 4) answer with a list of chunks; only its text chunks are the answer. */
function openAIText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

/**
 * Request fields that differ by model. All of these models think by default; where the provider lets it be turned off
 * it is, as the models before them did not think either and the token limit of a request includes the thinking.
 */
function modelFields({ provider, model }: AIClientConfig, maxTokens: number): Record<string, unknown> {
  const m = model.trim().toLowerCase();
  // An own endpoint that is asked for one of OpenAI's models gets the form that model needs: OpenAI may stand behind it.
  const openai = provider === "OPENAI" || provider === "CUSTOM";
  // `max_tokens` is refused by the o-series and by later OpenAI models; Kimi K3 names only the new field.
  const limit = (openai && /^(o\d|gpt-([5-9]|\d\d))/.test(m)) || (provider === "KIMI" && m.startsWith("kimi-k3"))
    ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens };
  // From GPT-5.4 on Chat Completions takes tools only with "none".
  if (openai && /^gpt-(5\.[456]|6)(-(sol|luna|terra|mini|nano))?(-\d{4}-\d{2}-\d{2})?$/.test(m)) return { ...limit, reasoning_effort: "none" };
  if (provider === "DEEPSEEK" && /^deepseek-(flash|v4)/.test(m)) return { ...limit, thinking: { type: "disabled" } };
  if (provider === "QWEN" && /^qwen(3\.[5-9]|4)-/.test(m)) return { ...limit, enable_thinking: false };
  // Always reasons, and at "high" when nothing is said.
  if (provider === "MISTRAL" && m.startsWith("mistral-large-4")) return { ...limit, reasoning_effort: "low" };
  return limit;
}

function normalizeOpenAIToolCalls(raw: unknown): ChatToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((tc: any) => tc && typeof tc === "object" && tc.function)
    .map((tc: any, i: number) => ({
      // Some local shims (Ollama) omit ids — synthesize a stable one.
      id: typeof tc.id === "string" && tc.id ? tc.id : `call_${i}`,
      name: String(tc.function?.name ?? ""),
      // Spec says `arguments` is a JSON string; a few providers hand back
      // an object — normalize both to a JSON string.
      argumentsJson:
        typeof tc.function?.arguments === "string"
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments ?? {}),
    }))
    .filter((tc) => tc.name !== "");
}

function normalizeOpenAIFinishReason(reason: unknown): ChatStopReason {
  switch (reason) {
    case "stop": return "stop";
    case "tool_calls":
    case "function_call": return "tool_calls";
    case "length": return "length";
    case "content_filter": return "refused";
    default: return "unknown";
  }
}

/** Gemini: normalized tools → `tools:[{functionDeclarations}]`. */
export function toGeminiTools(tools: ChatToolDef[]): Array<Record<string, unknown>> {
  return [{
    functionDeclarations: tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
  }];
}

/** Gemini: canonical transcript → `contents` with functionCall /
 * functionResponse parts. functionResponse needs the function NAME, resolved
 * from the assistant turn that requested the call (toolCallId → name lookup),
 * and the call's id where Gemini gave one.
 *
 * Gemini 3 and later sign their tool calls and refuse a request whose calls
 * come back without the signature. Calls that another model made (failover,
 * an older transcript) have none; Google's page names a fixed text for them. */
export function toGeminiContents(messages: ChatMessage[], model = ""): Array<Record<string, unknown>> {
  const idToCall = new Map<string, { name: string; ownId?: string }>();
  const signs = !/^gemini-((pro|flash)$|[12][.-])/.test(model.trim().toLowerCase()) && model !== "";
  let results: Array<Record<string, unknown>> | undefined;
  const contents: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role !== "tool") results = undefined;
    if (m.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      const own = m.toolCalls?.map((tc) => carryFor(tc, { provider: "GOOGLE", model })) ?? [];
      const signed = own.some((carry) => carry?.signature);
      for (const [i, tc] of (m.toolCalls ?? []).entries()) {
        const ownId = own[i]?.ownId ? tc.id : undefined;
        idToCall.set(tc.id, { name: tc.name, ...(ownId ? { ownId } : {}) });
        // Of parallel calls only the first is signed.
        const signature = own[i]?.signature ?? (signs && !signed && i === 0 ? "skip_thought_signature_validator" : undefined);
        parts.push({
          functionCall: { ...(ownId ? { id: ownId } : {}), name: tc.name, args: safeParseArgs(tc.argumentsJson) },
          ...(signature ? { thoughtSignature: signature } : {}),
        });
      }
      if (parts.length === 0) parts.push({ text: "" });
      contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const call = m.toolCallId ? idToCall.get(m.toolCallId) : undefined;
      let response: Record<string, unknown>;
      try {
        const parsed = JSON.parse(m.content);
        response =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { result: m.content };
      } catch {
        response = { result: m.content };
      }
      const part = { functionResponse: { ...(call?.ownId ? { id: call.ownId } : {}), name: call?.name ?? "unknown_function", response } };
      // The answers to parallel calls belong to one turn.
      if (results) results.push(part);
      else contents.push({ role: "user", parts: (results = [part]) });
    } else {
      // Same steering-after-tool-results case as the Anthropic projection:
      // fold a plain user turn into a directly preceding user content so
      // roles keep alternating (E2/T4 unified loop).
      const last = contents[contents.length - 1];
      if (last && last.role === "user" && Array.isArray(last.parts)) {
        (last.parts as Array<Record<string, unknown>>).push({ text: m.content });
      } else {
        contents.push({ role: "user", parts: [{ text: m.content }] });
      }
    }
  }
  return contents;
}

/** Anthropic: normalized tools → SDK Tool[] (`input_schema`). Same source
 * of truth as buildAnthropicTools (claude.ts) — the registry JSON Schema. */
export function toAnthropicTools(tools: ChatToolDef[]): Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters as Tool["input_schema"],
  }));
}

/** Anthropic: canonical transcript → MessageParam[]. Assistant toolCalls
 * become tool_use blocks; consecutive role:"tool" results merge into ONE
 * user message of tool_result blocks (the API expects alternating roles). */
export function toAnthropicMessages(messages: ChatMessage[]): MessageParam[] {
  const out: MessageParam[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      const data = m.image?.base64();
      const block = {
        type: "tool_result" as const,
        tool_use_id: m.toolCallId ?? "",
        // Only here is it known whether the bytes are really there.
        content: data ? [{ type: "text" as const, text: m.content }, { type: "text" as const, text: attachedWords },
          { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data } }] : m.image?.goneWords() ?? m.content,
      };
      const last = out[out.length - 1];
      if (
        last &&
        last.role === "user" &&
        Array.isArray(last.content) &&
        last.content.every((b) => (b as { type?: string }).type === "tool_result")
      ) {
        (last.content as Array<typeof block>).push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    } else if (m.role === "assistant" && m.toolCalls?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: safeParseArgs(tc.argumentsJson) });
      }
      out.push({ role: "assistant", content: blocks as unknown as MessageParam["content"] });
    } else {
      // Merge a plain user turn into a directly preceding user message
      // (tool_result batch or plain text). Keeps the strict user/assistant
      // alternation valid when the agent loop injects steering text right
      // after tool results (E2/T4 unified loop).
      const last = out[out.length - 1];
      if (m.role === "user" && last && last.role === "user") {
        if (typeof last.content === "string") {
          last.content = `${last.content}\n\n${m.content}`;
        } else if (Array.isArray(last.content)) {
          (last.content as unknown as Array<Record<string, unknown>>).push({ type: "text", text: m.content });
        } else {
          out.push({ role: m.role, content: m.content });
        }
      } else {
        out.push({ role: m.role, content: m.content });
      }
    }
  }
  return out;
}

function normalizeAnthropicStopReason(reason: string | null): ChatStopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence": return "stop";
    case "tool_use": return "tool_calls";
    case "max_tokens": return "length";
    case "refusal": return "refused";
    default: return "unknown";
  }
}

/** Spend evidence of a single-send call: `sent` right before the request, `failed` with the raw transport error. */
type WireMark = Readonly<{ sent(): void; failed(err: unknown): void }>;

// ─── Anthropic implementation ─────────────────────────────

/** The SDK has its own HTTP stack; this is its hook before each attempt, with the final URL. */
class EgressBoundAnthropic extends Anthropic {
  protected override async prepareRequest(
    ...[request, { url }]: Parameters<Anthropic["prepareRequest"]>
  ): Promise<void> {
    bindSdkRequest(url, request);
    // A member's key never follows a redirect to another host.
    if (currentMemberPayer()) (request as { redirect?: RequestInit["redirect"] }).redirect = "error";
  }
}

async function callAnthropic(
  config: AIClientConfig,
  systemPrompt: string,
  messages: MessageParam[],
  maxTokens: number,
  tools?: ChatToolDef[],
  guarded = false,
  wire?: WireMark,
): Promise<ChatCompletionResult> {
  // On a resumed step the outer loop checks ownership between attempts.
  const client = new EgressBoundAnthropic({ apiKey: clientApiKey(config), ...(guarded ? { maxRetries: 0 } : {}),
    // A member's key goes to the provider only, not to a gateway or token the server's environment names.
    ...(currentMemberPayer() ? { baseURL: "https://api.anthropic.com", authToken: null } : {}) });
  let response: Awaited<ReturnType<typeof client.messages.create>>;
  try {
    wire?.sent();
    response = await client.messages.create({
      model: config.model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages,
      ...(tools?.length ? { tools: toAnthropicTools(tools) } : {}),
    });
  } catch (err) {
    wire?.failed(err);
    if (isEgressRuleDenial(err)) {
      throw new Error("Refusing to call ANTHROPIC: destination policy rejected the request.");
    }
    throw new ProviderHttpError("ANTHROPIC", config.model, providerStatus(err), err instanceof Error ? err.message : "");
  }

  const content = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");

  const toolCalls: ChatToolCall[] = response.content
    .filter((b) => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      name: b.name,
      argumentsJson: JSON.stringify(b.input ?? {}),
    }));

  return {
    content,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    // Report the model the API actually answered with (handles server-side
    // downgrades / tier overrides) — pricing consumers depend on it.
    ...(process.env.RUN_COST_ATTRIBUTION === "true" ? { reportedModel: reportedModel(response.model) } : {}),
    model: response.model ?? config.model,
    provider: "ANTHROPIC",
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    stopReason:
      toolCalls.length > 0 ? "tool_calls" : normalizeAnthropicStopReason(response.stop_reason),
    ...(tools?.length ? { toolUseMode: "native" as const } : {}),
  };
}

/**
 * The written and the read part of a prompt, both inside `prompt_tokens`. Counts that contradict each other are taken
 * as a prompt written whole, the dearest case for that prompt: inside the hold, and the paid answer is kept.
 * DeepSeek does not say that its hit lies inside `prompt_tokens`, so it is taken only when hit and miss add up to it.
 * Anthropic caches only what a request marks, and no request here does.
 */
function cacheParts(provider: AIProviderType, usage: any, inputTokens: unknown): Pick<ChatCompletionResult, "cacheWriteTokens" | "cacheReadTokens"> {
  const hit = usage.prompt_cache_hit_tokens;
  const [written, read] = provider === "DEEPSEEK"
    ? [0, Number.isSafeInteger(hit) && hit + usage.prompt_cache_miss_tokens === inputTokens ? hit : 0]
    : [usage.prompt_tokens_details?.cache_write_tokens ?? 0, usage.prompt_tokens_details?.cached_tokens ?? 0];
  if ((written === 0 && read === 0) || !Number.isSafeInteger(inputTokens)) return {};
  if (![written, read].every(n => Number.isSafeInteger(n) && n >= 0) || written + read > (inputTokens as number)) return { cacheWriteTokens: inputTokens as number };
  return { ...(written ? { cacheWriteTokens: written } : {}), ...(read ? { cacheReadTokens: read } : {}) };
}

// ─── OpenAI-compatible implementation (OpenAI, Groq, Mistral, OpenRouter) ──

async function callOpenAICompatible(
  config: AIClientConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens: number,
  tools?: ChatToolDef[],
  reasoningEffort?: ReasoningEffort,
  assertResumeClaim?: () => Promise<void>,
  single = false,
  wire?: WireMark,
  tenantId?: string,
): Promise<ChatCompletionResult> {
  // Resolve base URL: tenant-supplied override (Settings → AI Provider →
  // Custom base URL) wins over the per-provider hardcoded default. This
  // is what makes OLLAMA / LMSTUDIO / CUSTOM work — those providers don't
  // talk to a SaaS endpoint, they hit whatever URL the user pointed at.
  const defaultUrl = PROVIDER_BASE_URLS[config.provider as keyof typeof PROVIDER_BASE_URLS];
  const baseUrl = (config.baseUrl?.trim() || defaultUrl || "").replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error(
      `${config.provider} requires a base URL. Set it in Settings → AI Provider.`,
    );
  }

  // SSRF guard for tenant-controlled URLs. Loopback/private networks are
  // available only in an explicitly offline/self-hosted deployment. In SaaS,
  // every tenant-controlled URL — including OLLAMA / LMSTUDIO / CUSTOM — uses
  // the strict policy. Cloud metadata IPs are refused in every mode.
  const isLocalProvider = LOCAL_PROVIDERS.has(config.provider);
  // Self-hosted deployments may legitimately point CUSTOM at an internal
  // VPC LLM (e.g. on-prem vLLM behind a private subnet). The OFFLINE_MODE
  // env knob signals an air-gapped deployment, and `allowPrivateNetworks`
  // tracks that. Anyone running the SaaS production deployment has
  // OFFLINE_MODE=false, so loopback and private ranges stay blocked there.
  const allowLocalNetworks = isLocalProvider && env.OFFLINE_MODE;
  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    // Local providers (Ollama, LM Studio) often run without auth — only
    // attach Authorization if the user supplied a key. Cloud providers
    // require it and will return 401 when it is missing.
    const apiKey = clientApiKey(config);
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    if (config.provider === "OPENROUTER") {
      headers["HTTP-Referer"] = "https://braavolabs.com";
      headers["X-Title"] = "Braavolabs";
    }
    return headers;
  };
  const requestMessages = toOpenAIMessages(systemPrompt, messages, config);

  const requestBody: Record<string, unknown> = {
    model: config.model,
    messages: requestMessages,
    ...modelFields(config, maxTokens),
  };
  if (reasoningEffort !== undefined) requestBody.reasoning_effort = reasoningEffort;
  if (tools?.length) {
    requestBody.tools = toOpenAITools(tools);
    requestBody.tool_choice = "auto";
  }
  const prepareRequest = () => ({
    headers: buildHeaders(),
  });
  const networkPolicy = allowLocalNetworks
    ? {
        allowLoopback: true,
        allowPrivateNetworks: true,
        requireLocalDestination: true,
        prepareRequest,
      }
    : {
        allowLoopback: false,
        allowPrivateNetworks: false,
        requireHttps: true,
        prepareRequest,
        tenantEgress: { purpose: "llm" as const, ...(tenantId ? { tenantId } : {}) },
      };

  // Local providers can be slow on the first request (model load into
  // RAM) — give them a generous timeout. Cloud providers should respond
  // in <60s; if they don't something else is wrong.
  const timeoutMs = LOCAL_PROVIDERS.has(config.provider) ? 240_000 : 60_000;

  // Rate limits are a fact of life on shared/free tiers (the Groq trial
  // pool's tokens-per-minute window in particular) — a single 429 must
  // not fail a whole run step. Retry 429 + transient 5xx with backoff,
  // honoring Retry-After when the provider sends one. Local providers
  // don't rate-limit; they keep the single-shot path.
  const maxAttempts = LOCAL_PROVIDERS.has(config.provider) || single ? 1 : 3;
  // Another server that takes the name of an OpenAI model may know only the older form and refuse the newer fields. It is
  // then asked once more in that form, before anything was answered. Not on a governed send: that is one request.
  let olderForm = config.provider === "CUSTOM" && !single && "max_completion_tokens" in requestBody;
  let response!: Response;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && assertResumeClaim) await assertResumeClaim();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      wire?.sent();
      response = await safeExternalFetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      }, networkPolicy);
    } catch (err) {
      clearTimeout(timer);
      wire?.failed(err);
      if (err instanceof SsrfError) {
        throw new Error(
          `Refusing to call ${config.provider}: destination policy rejected the request.`,
        );
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          `${config.provider} timeout after ${timeoutMs / 1000}s. ` +
            (LOCAL_PROVIDERS.has(config.provider)
              ? "Local model may need to load — increase timeout or pre-warm with a small request."
              : "Provider unreachable."),
        );
      }
      if (LOCAL_PROVIDERS.has(config.provider)) {
        throw new Error(
          `${config.provider} endpoint is unreachable from the Braavolabs API server. ` +
            "Verify the endpoint is running and reachable from that server.",
        );
      }
      throw err;
    }
    clearTimeout(timer);

    if (olderForm && (response.status === 400 || response.status === 422)) {
      const refusal = await response.clone().text().catch(() => "");
      // About tools it is the model that refuses; that is read below.
      if (/max_completion_tokens|reasoning_effort/.test(refusal) && !/tool|function/i.test(refusal)) {
        olderForm = false;
        delete requestBody.max_completion_tokens;
        if (reasoningEffort === undefined) delete requestBody.reasoning_effort;
        requestBody.max_tokens = maxTokens;
        await assertResumeClaim?.();
        attempt--;
        continue;
      }
    }

    const retryable =
      response.status === 429 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 529;
    if (response.ok || !retryable || attempt === maxAttempts) break;

    // Prefer the provider's own Retry-After (seconds); else back off
    // 20s → 40s, which spans a fresh tokens-per-minute window.
    const retryAfterRaw = Number(response.headers.get("retry-after"));
    const waitMs =
      Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
        ? Math.min(retryAfterRaw * 1000 + 1000, 65_000)
        : attempt * 20_000;
    await response.text().catch(() => undefined); // drain before retry
    await new Promise((r) => setTimeout(r, waitMs));
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => "unknown error");
    // A 400 that mentions tools/functions while we sent a `tools` payload
    // means the MODEL cannot do native function-calling (gemma3,
    // deepseek-reasoner, …) — signal the caller to downgrade to
    // prompt-embedding instead of failing the run (plan §2.1).
    const refusal = new ProviderHttpError(config.provider, config.model, response.status, errorText);
    // A missing signature is a fault of the request, not of the model; without its tools the run would go on half blind.
    if (tools?.length && response.status === 400 && /tool|function/i.test(errorText) && !/signature/i.test(errorText) && !isRetiredRefusal(refusal)) {
      throw new ToolsUnsupportedError(config.provider, config.model);
    }
    throw refusal;
  }

  const data = await response.json() as any;
  const choice = data.choices?.[0] ?? {};
  const message = choice.message ?? {};
  // `content` is null when the model answers with tool calls only.
  const content = openAIText(message.content);
  const usage = data.usage ?? {};
  const inputTokens = usage.prompt_tokens ?? usage.prompt_eval_count;
  const outputTokens = usage.completion_tokens ?? usage.eval_count;
  const toolCalls = withCarry(normalizeOpenAIToolCalls(message.tool_calls), message, config);

  return {
    content,
    // Ollama returns prompt_eval_count / eval_count in /api/chat but the
    // /v1/chat/completions OpenAI-shim populates prompt_tokens /
    // completion_tokens. Some local servers omit usage entirely → 0.
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...cacheParts(config.provider, usage, inputTokens),
    ...(inputTokens == null || outputTokens == null ? { usageIncomplete: true as const } : {}),
    ...(process.env.RUN_COST_ATTRIBUTION === "true" ? { reportedModel: reportedModel(data.model), ...(answeredUnlisted(data.model, config.model) ? { answeredUnlisted: true as const } : {}) } : {}),
    model: config.model,
    provider: config.provider,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    // Some shims report finish_reason:"stop" even when tool_calls are
    // present — the presence of tool calls wins.
    stopReason:
      toolCalls.length > 0
        ? "tool_calls"
        : normalizeOpenAIFinishReason(choice.finish_reason),
    ...(tools?.length ? { toolUseMode: "native" as const } : {}),
  };
}

// ─── Google Gemini implementation ─────────────────────────

/** `promptFeedback.blockReason` and the finish reasons that mean "held back" (generateContent reference). */
const GEMINI_REFUSALS = /^(SAFETY|RECITATION|LANGUAGE|OTHER|BLOCKLIST|PROHIBITED_CONTENT|SPII|MODEL_ARMOR|IMAGE_\w+)$/;

async function callGoogle(
  config: AIClientConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens: number,
  tools?: ChatToolDef[],
  wire?: WireMark,
): Promise<ChatCompletionResult> {
  // Convert canonical transcript to Gemini format (functionCall /
  // functionResponse parts included — see toGeminiContents).
  const contents = toGeminiContents(messages, config.model);

  // API key travels in the x-goog-api-key header — NOT the URL query
  // string, which leaks into access logs and proxies (D-001).
  wire?.sent();
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": clientApiKey(config) },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { maxOutputTokens: maxTokens },
        ...(tools?.length ? { tools: toGeminiTools(tools) } : {}),
      }),
      ...(currentMemberPayer() ? { redirect: "error" as const } : {}),
    },
  ).catch((err: unknown) => {
    wire?.failed(err);
    throw err;
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "unknown error");
    const refusal = new ProviderHttpError("GOOGLE", config.model, response.status, errorText);
    // "Function call … is missing a thought_signature" speaks about the request, not about what the model can do.
    if (tools?.length && response.status === 400 && /tool|function/i.test(errorText) && !/signature/i.test(errorText) && !isRetiredRefusal(refusal)) {
      throw new ToolsUnsupportedError("GOOGLE", config.model);
    }
    throw refusal;
  }

  const data = await response.json() as any;
  const candidate = data.candidates?.[0] ?? {};
  const parts: any[] = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter((p) => typeof p?.text === "string" && p.thought !== true)
    .map((p) => p.text)
    .join("");
  const usage = data.usageMetadata ?? {};
  // MAL-02: thinking is billed at the output price but reported apart from the answer (thoughtsTokenCount), and so is
  // the prompt of a tool turn (toolUsePromptTokenCount). A total above the parts we know means unknown usage.
  const inputTokens = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
  const outputTokens = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
  const uncounted = usage.totalTokenCount != null && usage.totalTokenCount > inputTokens + outputTokens;

  // Older Gemini models give their calls no id — synthesize stable ones so the
  // canonical transcript (and the tool-result round trip) can reference them.
  const toolCalls: ChatToolCall[] = parts
    .filter((p) => p?.functionCall && typeof p.functionCall.name === "string")
    .map((p, i) => {
      const ownId = typeof p.functionCall.id === "string" && p.functionCall.id !== "";
      const signature = typeof p.thoughtSignature === "string" && p.thoughtSignature !== "";
      return {
        id: ownId ? p.functionCall.id as string : `gemini_call_${i}`,
        name: p.functionCall.name as string,
        argumentsJson: JSON.stringify(p.functionCall.args ?? {}),
        ...(ownId || signature ? { carry: {
          by: modelId(config),
          ...(signature ? { signature: p.thoughtSignature as string } : {}),
          ...(ownId ? { ownId: true as const } : {}),
        } } : {}),
      };
    });

  // A held back prompt has no candidate at all; a held back answer names its reason instead of STOP.
  const reason: unknown = data.promptFeedback?.blockReason ?? candidate.finishReason;
  const refused = toolCalls.length === 0 && typeof reason === "string" && GEMINI_REFUSALS.test(reason);
  const content = text;

  return {
    content,
    inputTokens,
    outputTokens,
    ...(usage.promptTokenCount == null || usage.candidatesTokenCount == null || uncounted ? { usageIncomplete: true as const } : {}),
    ...(process.env.RUN_COST_ATTRIBUTION === "true" ? { reportedModel: reportedModel(data.modelVersion), ...(answeredUnlisted(data.modelVersion, config.model) ? { answeredUnlisted: true as const } : {}) } : {}),
    model: config.model,
    provider: "GOOGLE",
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    stopReason:
      toolCalls.length > 0
        ? "tool_calls"
        : candidate.finishReason === "STOP"
          ? "stop"
          : candidate.finishReason === "MAX_TOKENS"
            ? "length"
            : refused ? "refused" : "unknown",
    ...(tools?.length ? { toolUseMode: "native" as const } : {}),
  };
}

// ─── Public interface ─────────────────────────────────────

/**
 * Unified chat completion — handles all supported providers.
 * Pass `messages` as plain ChatMessage[] (role + content strings; assistant
 * turns may carry `toolCalls`, tool results travel as role:"tool").
 * For Anthropic, the system prompt is sent separately.
 *
 * Tool use (E2/T3): pass `options.tools` to enable NATIVE function-calling.
 * The normalized ChatToolDef list is translated per provider (OpenAI
 * `tools/function`, Gemini `functionDeclarations`, Anthropic `input_schema`)
 * and the response is normalized back into `result.toolCalls`. Throws
 * ToolsUnsupportedError (pre-flight or on the provider's 400) when the
 * model can't do native tools — callers downgrade to prompt-embedding.
 */
export async function chatCompletion(
  config: AIClientConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens = 4096,
  options: ChatCompletionOptions = {},
): Promise<ChatCompletionResult> {
  // EK1-06: personal data leaves as marks and comes back as values (switch MODEL_TEXT_MASKING, OFF: nothing changes).
  const text = modelText(systemPrompt, messages);
  return text.restore(await sendCompletion(config, text.system, text.messages, maxTokens, options));
}

async function sendCompletion(
  config: AIClientConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens: number,
  options: ChatCompletionOptions,
): Promise<ChatCompletionResult> {
  // EKP-03 c: inside a loop on a member's own key no other credential is dialed (no-op elsewhere).
  assertMemberPayerConfig(config);
  if (options.stopScope !== false) await refuseStoppedWork({ tenantId: options.tenantId, companyId: options.stopScope?.companyId });
  // This transport has no all-in price guarantee. Only the offline path
  // enforces a local destination on every hop, even for CUSTOM endpoints.
  // MAL-01: a governed send carries a single-use token (one request, no retries).
  // Local endpoints are the tenant's own and exempt from spend limits (founder policy 2026-12-20).
  const single = consumeSingleSend(options.singleSend);
  // A single send is one request, so its refusal before sending proves that nothing left.
  const token = options.singleSend;
  const wire: WireMark | undefined = single ? {
    sent: () => markWire(token),
    failed: (err) => { if (isDeniedBeforeSend(err)) unmarkWire(token); },
  } : undefined;
  if (process.env.PROVIDER_SPEND_CAP === "true" && !single && !LOCAL_PROVIDERS.has(config.provider)) {
    throw new Error("Provider spend blocked: unbounded transport");
  }
  // Before credentials, DNS, retries or any transport; unsupported explicit controls fail closed.
  assertReasoningEffortSupported(config, options.reasoningEffort);
  // Direct completions also cross this boundary. Anonymous calls cannot
  // establish authority for a configured team, even on transport retries.
  const authorize = teamDispatch(options.tenantId);
  if (authorize) {
    const { assertResumeClaim, reasoningEffort } = options;
    options = {
      ...options,
      reasoningEffort: await authorize(config, reasoningEffort),
      assertResumeClaim: async () => {
        await assertResumeClaim?.();
        await authorize(config, reasoningEffort);
      },
    };
  }
  const tools = options.tools?.length ? options.tools : undefined;
  logger.debug(
    { provider: config.provider, model: config.model, toolCount: tools?.length ?? 0 },
    "AI chat completion",
  );

  // Pre-flight capability gate (cheap): known-incapable models and
  // kill-switched providers never reach the wire with a `tools` payload.
  if (tools && !supportsNativeToolUse(config.provider, config.model)) {
    throw new ToolsUnsupportedError(
      config.provider,
      config.model,
      "blocked pre-flight (TOOL_INCAPABLE_MODEL_PREFIXES or NATIVE_TOOLUSE_PROVIDERS kill-switch)",
    );
  }

  // Air-gapped / offline mode: only LOCAL_PROVIDERS (Ollama, LM Studio,
  // Custom-with-localhost) are allowed. Cloud providers leak data and
  // need DNS that an air-gapped deployment doesn't have. Operators set
  // OFFLINE_MODE=true in env when running on segregated networks.
  if (envOfflineMode() && !LOCAL_PROVIDERS.has(config.provider)) {
    throw new Error(
      `OFFLINE_MODE blocks cloud LLM provider "${config.provider}". Switch the tenant to OLLAMA / LMSTUDIO / CUSTOM with a local base URL.`,
    );
  }

  switch (config.provider) {
    case "ANTHROPIC": {
      // Canonical transcript → Anthropic MessageParam[] projection
      // (tool_use / tool_result blocks included — plan §2.2 / A8).
      return callAnthropic(config, systemPrompt, toAnthropicMessages(messages), maxTokens, tools, !!options.assertResumeClaim || single, wire);
    }

    case "GOOGLE":
      return callGoogle(config, systemPrompt, messages.filter((m) => m.role !== "system"), maxTokens, tools, wire);

    case "OPENAI":
    case "MISTRAL":
    case "GROQ":
    case "OPENROUTER":
    case "DEEPSEEK":
    case "KIMI":
    case "QWEN":
    case "CEREBRAS":
    case "ZHIPU":
    // Local-first / self-hosted — same OpenAI Chat Completions wire format,
    // user-supplied baseUrl resolves to localhost or any LiteLLM-style
    // proxy. apiKey is optional (Ollama default = no auth).
    case "OLLAMA":
    case "LMSTUDIO":
    case "CUSTOM":
      return callOpenAICompatible(config, systemPrompt, messages.filter((m) => m.role !== "system"), maxTokens, tools, options.reasoningEffort, options.assertResumeClaim, single, wire, options.tenantId);

    default:
      throw new Error(`Unsupported AI provider: ${config.provider}`);
  }
}

// ─── Tenant config helpers ────────────────────────────────

import { prisma, tenantTx } from "../lib/db";

/** Lazy accessor so tests can mock env without re-importing. */
function envOfflineMode(): boolean {
  return env.OFFLINE_MODE === true;
}

/**
 * Load a tenant-owned AI config. Shared process-level provider keys are never
 * a tenant completion fallback; callers fail closed until the tenant supplies
 * BYOK or selects a usable local provider.
 *
 * Multi-key BYOK (E2/T6): a tenant now keeps one UserAIConfig row per
 * provider; this resolves to the DEFAULT row (isDefault=true). The
 * createdAt tiebreaker keeps legacy single-row tenants deterministic even
 * if a row somehow lost its default flag. Walking the OTHER rows as a
 * failover chain is T7's job — this function stays single-row semantics.
 */
export async function getTenantAIConfig(tenantId: string): Promise<AIClientConfig> {
  const aiConfig = await prisma.userAIConfig.findFirst({
    where: { tenantId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });

  if (aiConfig) {
    const provider = aiConfig.provider as AIProviderType;
    const isLocal = LOCAL_PROVIDERS.has(provider);
    const baseUrl = aiConfig.baseUrl?.trim() || undefined;

    if (provider === "CUSTOM" && !baseUrl) {
      throw new Error(
        "CUSTOM local provider requires a tenant-owned base URL. Configure it in Settings → AI Provider.",
      );
    }

    // A stored credential is represented by a non-secret marker plus a
    // memoized resolver. No decrypt occurs while configuration/chain objects
    // are built; the transport invokes the resolver only after destination
    // validation. Local providers without a key remain genuinely keyless.
    if (isLocal || aiConfig.encryptedApiKey) {
      const getApiKey = aiConfig.encryptedApiKey
        ? createTenantApiKeyResolver(aiConfig.encryptedApiKey, tenantId, provider, isLocal)
        : undefined;
      return {
        provider,
        model: aiConfig.model,
        apiKey: getApiKey ? TENANT_CREDENTIAL_MARKER : "",
        ...(getApiKey ? { getApiKey } : {}),
        // Tenant-supplied custom base URL (Settings UI). Empty → adapter
        // falls back to PROVIDER_BASE_URLS default (e.g. localhost:11434
        // for Ollama). Trim to avoid trailing-slash double-slash issues.
        baseUrl,
      };
    }
  }

  throw new Error(
    "No usable tenant-owned AI provider configured. Add a BYOK API key or configure a local provider in Settings → AI Provider.",
  );
}

/** Encrypt and save tenant AI config. baseUrl is optional and only set
 * when present (used by OLLAMA / LMSTUDIO / CUSTOM, plus rare cases like
 * Azure-OpenAI proxies). apiKey is optional for local providers.
 *
 * Multi-key BYOK (E2/T6): upserts the (tenant, provider) row and promotes
 * it to the tenant's DEFAULT config — preserving the legacy contract of
 * PUT /settings/ai-config ("this is now my active provider"). Sibling
 * rows are demoted first inside the same transaction so the partial
 * unique index (one default per tenant) can never fire; the demoted rows
 * keep their encrypted keys and remain available as failover links (T7).
 */
export async function saveTenantAIConfig(
  tenantId: string,
  provider: AIProviderType,
  model: string,
  apiKey: string,
  baseUrl?: string,
  // E2/T7 — opt-in escape hatch (plan §2.2): may the run chain fall back to
  // trial/system providers once the tenant's own links are exhausted?
  // Evaluated from the DEFAULT row (this row becomes the default below).
  // undefined = leave the stored value untouched (default false in schema).
  allowSystemFallback?: boolean,
): Promise<void> {
  const encryptedApiKey = apiKey ? encryptForTenant(apiKey, tenantId) : null;
  const trimmedBaseUrl = baseUrl?.trim() || null;
  const fallbackPatch =
    allowSystemFallback === undefined ? {} : { allowSystemFallback };

  await tenantTx(async (tx) => {
    // Demote-then-promote: order matters — the one-default-per-tenant
    // partial unique index is checked per statement (non-deferrable).
    await tx.userAIConfig.updateMany({
      where: { tenantId, NOT: { provider }, isDefault: true },
      data: { isDefault: false },
    });
    await tx.userAIConfig.upsert({
      where: { tenantId_provider: { tenantId, provider } },
      update: { model, encryptedApiKey, baseUrl: trimmedBaseUrl, isDefault: true, ...fallbackPatch },
      create: { tenantId, provider, model, encryptedApiKey, baseUrl: trimmedBaseUrl, isDefault: true, ...fallbackPatch },
    });
  });
}
