// Founder spending policy 2026-12-20 (binding). See spend-policy.md.
//
// Braavolabs sells no model or token usage. A paid model call made for a
// customer runs on the customer's own key, a permitted subscription or a
// local model, never on a platform (Braavolabs-held) key.
import { LOCAL_PROVIDERS, type AIProviderType, type ChatMessage } from "../../services/ai-client";
import { modelText } from "../../lib/model-text";
import { MODEL_PRICES } from "../../lib/modelPricing";

/**
 * The platform cap. A compile-time constant: no tenant, company, request body,
 * environment variable or database row can change it. 0 means OFF, never
 * "unlimited". Any change needs a founder decision and a code review.
 */
export const PLATFORM_SPEND_POLICY = Object.freeze({
  version: "platform-spend.v1",
  monthlyCapMicros: 0n,
  taskCapMicros: 0n,
});

/** Who pays and how the call is metered. */
export type SpendRoute = "platform" | "tenant-key" | "member-key" | "subscription" | "local";

export class PlatformSpendOff extends Error {
  readonly reason = "platform-off";
  constructor() { super("Provider spend blocked: platform-key paid calls are off"); }
}

/**
 * A cap of 0 allows nothing. A cap never becomes unlimited: there is no
 * null / undefined / negative / NaN escape. Returns true only when a strictly
 * positive cap still has room for the whole worst case.
 */
export function capAllows(cap: bigint, used: bigint, worstCase: bigint): boolean {
  if (typeof cap !== "bigint" || typeof used !== "bigint" || typeof worstCase !== "bigint") return false;
  if (cap <= 0n || used < 0n || worstCase <= 0n) return false;
  return used + worstCase <= cap;
}

/** The platform route is checked against the constant, never a stored value. */
export function platformRouteAllows(worstCase: bigint, usedThisMonth = 0n, usedThisTask = 0n): boolean {
  return capAllows(PLATFORM_SPEND_POLICY.monthlyCapMicros, usedThisMonth, worstCase) &&
    capAllows(PLATFORM_SPEND_POLICY.taskCapMicros, usedThisTask, worstCase);
}

/**
 * Classify a credential route from server-side facts only. "system" and
 * "trial" are platform keys. Unknown sources fail closed as platform (OFF).
 * OLLAMA / LMSTUDIO / CUSTOM are tenant-owned endpoints: exempt from token
 * and task limits. A CUSTOM endpoint may still be a paid remote service: it
 * is the tenant's own and its price is unknown to us, so it is never priced.
 */
export function routeOf(source: string | undefined, provider: string): SpendRoute {
  if (source === "byok-default" || source === "byok-fallback") {
    return LOCAL_PROVIDERS.has(provider as AIProviderType) ? "local" : "tenant-key";
  }
  // The run owner's own key (EKP-03 c): cloud providers only, a local endpoint has no member key.
  if (source === "member-key") return LOCAL_PROVIDERS.has(provider as AIProviderType) ? "platform" : "member-key";
  if (source === "subscription") return "subscription";
  return "platform";
}

/** Routes on a customer's own key: metered with a worst-case hold before each send. */
export const isMeteredRoute = (route: SpendRoute | undefined): route is "tenant-key" | "member-key" =>
  route === "tenant-key" || route === "member-key";

/** Refuse a platform-key paid call before anything is sent. */
export function assertNotPlatformRoute(route: SpendRoute): void {
  if (route === "platform") throw new PlatformSpendOff();
}

// ── Worst-case pre-call price ───────────────────────────────────────────

/**
 * Premium over the base list price that a single call can reach: prompt-cache
 * writes (1.25x input), long-context tiers (2x input, 1.5x output). A call is
 * bounded at WORST_CASE_FACTOR times the base rate. Where both meet (GPT-6 above
 * 272K: 2.5x) the listed write rate is held instead (worstPrice).
 */
export const WORST_CASE_FACTOR = 2n;
/** Base-rate exceptions where a higher tier is more than the factor covers. */
const TIER_OVERRIDES: Record<string, { inputPerM: number; outputPerM: number; aboveInputTokens: number; withinFactor?: true }> = {
  // Haiku 5.5: $0.50 / $2.50 above 100K prompt tokens (table holds the base tier).
  "claude-haiku-5-5": { inputPerM: 0.5, outputPerM: 2.5, aboveInputTokens: 100_000 },
  // GPT-6: 2x input and 1.5x output above 272K. The factor covers that for the hold; the settled cost needs the rate.
  "gpt-6-sol": { inputPerM: 4, outputPerM: 15, aboveInputTokens: 272_000, withinFactor: true },
  "gpt-6-luna": { inputPerM: 0.2, outputPerM: 0.75, aboveInputTokens: 272_000, withinFactor: true },
  "openai/gpt-6-sol": { inputPerM: 4, outputPerM: 15, aboveInputTokens: 272_000, withinFactor: true },
  "openai/gpt-6-luna": { inputPerM: 0.2, outputPerM: 0.75, aboveInputTokens: 272_000, withinFactor: true },
};
type CacheRate = { readPerM: number; writePerM?: number };
const SOL: { base: CacheRate; long: CacheRate } = { base: { readPerM: 0.2, writePerM: 2.5 }, long: { readPerM: 0.4, writePerM: 5 } };
const LUNA: typeof SOL = { base: { readPerM: 0.01, writePerM: 0.125 }, long: { readPerM: 0.02, writePerM: 0.25 } };
/**
 * What the written and the read part of a prompt cost per 1M tokens, only where the provider's page lists it (read
 * 2026-12-26; spend-policy.md names the pages). Everything else is counted at the input price, which is never below a read.
 */
const CACHE_RATES: Record<string, { base: CacheRate; long?: CacheRate }> = {
  "gpt-6-sol": SOL, "openai/gpt-6-sol": SOL, "gpt-6-luna": LUNA, "openai/gpt-6-luna": LUNA,
  // At the peak-hour rate, like the table.
  "deepseek-flash": { base: { readPerM: 0.006 } },
  "deepseek-v4-pro": { base: { readPerM: 0.044 } },
  "mistral-large-4-0": { base: { readPerM: 0.07 } },
};
/** Per-message framing tokens and fixed overhead added to the byte bound. */
const FRAME_TOKENS_PER_MESSAGE = 64;
const FRAME_TOKENS_FIXED = 1024;

type Scaled = { input: bigint; output: bigint }; // micro-USD per 1M tokens, ×1e6

function scale(perM: number): bigint | null {
  if (!Number.isFinite(perM) || perM <= 0) return null;
  const scaled = Math.round(perM * 1e6);
  if (!Number.isSafeInteger(scaled) || Math.abs(scaled / 1e6 - perM) > 1e-9) return null;
  return BigInt(scaled);
}

/**
 * Exact-entry lookup only, plus an Anthropic dated snapshot of an exact
 * claude-* entry (claude-…-YYYYMMDD shares its alias price). Other vendors'
 * dated ids (gpt-4o-2024-05-13) can carry a different price: unknown. The display table's family prefix
 * fallback is NOT used: a prefix can map an expensive variant onto a cheap
 * entry. Anything else is "unknown", never zero.
 */
function priceEntry(model: string): (Scaled & { key: string }) | null {
  if (typeof model !== "string") return null;
  const exact = model.toLowerCase().trim();
  const key = Object.hasOwn(MODEL_PRICES, exact) ? exact
    : exact.startsWith("claude-") ? exact.replace(/-\d{8}$/, "") : exact;
  if (!Object.hasOwn(MODEL_PRICES, key)) return null;
  const input = scale(MODEL_PRICES[key].inputPerM);
  const output = scale(MODEL_PRICES[key].outputPerM);
  return input && output ? { key, input, output } : null;
}

/** A snapshot suffix: `-YYYYMMDD` or `-YYYY-MM-DD`. */
const SNAPSHOT_SUFFIX = /^-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * True when the provider's answered model id bills the same as the requested
 * one: identical, or a dated snapshot of it (`<requested>-YYYYMMDD` or
 * `<requested>-YYYY-MM-DD`) that resolves to the same price-table entry or to
 * an exact entry with the same price. A sibling model (`claude-sonnet-5` vs
 * `claude-sonnet-5-5`), a cheaper/dearer snapshot or an unpriced snapshot is
 * not the same model (fail closed).
 */
export function samePricedModel(requested: string, answered: string): boolean {
  if (typeof requested !== "string" || typeof answered !== "string") return false;
  if (answered === requested) return true;
  const want = requested.toLowerCase().trim();
  const got = answered.toLowerCase().trim();
  if (!got.startsWith(want) || !SNAPSHOT_SUFFIX.test(got.slice(want.length))) return false;
  const a = priceEntry(want);
  const b = priceEntry(got);
  if (!a || !b) return false;
  if (a.key === b.key) return true;
  return a.input === b.input && a.output === b.output &&
    !Object.hasOwn(TIER_OVERRIDES, a.key) && !Object.hasOwn(TIER_OVERRIDES, b.key);
}

export function listPrice(model: string): Scaled | null {
  const entry = priceEntry(model);
  return entry ? { input: entry.input, output: entry.output } : null;
}

/** The higher rate of a long prompt, or null when none is listed for this model and size. */
export function listPriceAt(model: string, inputTokens: number): { inputPerM: number; outputPerM: number } | null {
  const key = priceEntry(model)?.key;
  const tier = key !== undefined && Object.hasOwn(TIER_OVERRIDES, key) ? TIER_OVERRIDES[key] : null;
  return tier && inputTokens > tier.aboveInputTokens ? { inputPerM: tier.inputPerM, outputPerM: tier.outputPerM } : null;
}

function worstPrice(model: string, inputTokens: bigint): Scaled | null {
  const entry = priceEntry(model);
  if (!entry) return null;
  const listed = Object.hasOwn(TIER_OVERRIDES, entry.key) ? TIER_OVERRIDES[entry.key] : null;
  const tier = listed?.withinFactor ? null : listed;
  const input = tier ? scale(tier.inputPerM) : entry.input;
  const output = tier ? scale(tier.outputPerM) : entry.output;
  if (!input || !output) return null;
  const held = input * WORST_CASE_FACTOR;
  const written = listed && inputTokens > BigInt(listed.aboveInputTokens) && Object.hasOwn(CACHE_RATES, entry.key)
    ? scale(CACHE_RATES[entry.key].long?.writePerM ?? 0) : null;
  return { input: written !== null && written > held ? written : held, output: output * WORST_CASE_FACTOR };
}

/** micro-USD for `tokens` at `perMScaled` (micro-USD per 1M tokens ×1e6), rounded up. */
function cost(tokens: bigint, perMScaled: bigint): bigint {
  const denominator = 1_000_000n;
  return (tokens * perMScaled + denominator - 1n) / denominator;
}

/** Usage-bound metadata. Carries sizes, never content or credentials. */
export type CallBound = Readonly<{
  /** UTF-8 bytes of everything sent: system prompt, messages, tool schemas. */
  inputBytes: number;
  messageCount: number;
  /** The max output tokens the request carries (includes reasoning tokens). */
  maxOutputTokens: number;
  /** Upper bound for the pictures it carries; absent without any. */
  imageTokens?: number;
}>;

export function validBound(bound: unknown): bound is CallBound {
  const b = bound as CallBound | null;
  return !!b && [b.inputBytes, b.messageCount, b.maxOutputTokens, ...(b.imageTokens === undefined ? [] : [b.imageTokens])]
    .every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0) && b.maxOutputTokens > 0;
}

/** BIL-02: half as much again as the larger of the two published ways to count a picture. */
function pictureTokens(message: unknown): number {
  const facts = (message as { image?: { facts?: { width: number; height: number } } } | null)?.image?.facts;
  if (!facts) return 0;
  const { width, height } = facts;
  return Math.ceil(1.5 * Math.max((width * height) / 750, (Math.ceil(width / 28) + 1) * (Math.ceil(height / 28) + 1)));
}

/** Measure a request without keeping any of it. */
export function measureCall(payload: { system: string; messages: readonly unknown[]; tools?: unknown; maxOutputTokens: number }): CallBound {
  // EK1-06: what is sent, that is with marks instead of personal data while that switch is on. A picture stays at its message.
  const sent = modelText(payload.system, payload.messages as ChatMessage[]);
  const bytes = Buffer.byteLength(JSON.stringify([sent.system, sent.messages, payload.tools ?? null]), "utf8");
  const imageTokens = sent.messages.reduce<number>((sum, m) => sum + pictureTokens(m), 0);
  return Object.freeze({ inputBytes: bytes, messageCount: payload.messages.length, maxOutputTokens: payload.maxOutputTokens,
    ...(imageTokens ? { imageTokens } : {}) });
}

/**
 * Pre-call worst-case cost in micro-USD, or null when the price is unknown.
 * Byte-level tokenizers emit at most one token per input byte, so bytes plus
 * framing bound the prompt. Output is bounded by the request's max tokens.
 */
export function worstCaseMicros(model: string, bound: CallBound): bigint | null {
  if (!validBound(bound)) return null;
  const inputTokens = BigInt(bound.inputBytes) + BigInt(bound.messageCount * FRAME_TOKENS_PER_MESSAGE + FRAME_TOKENS_FIXED) + BigInt(bound.imageTokens ?? 0);
  const price = worstPrice(model, inputTokens);
  if (!price) return null;
  const total = cost(inputTokens, price.input) + cost(BigInt(bound.maxOutputTokens), price.output);
  return total > 0n ? total : null;
}

/** The parts of the prompt a provider wrote to or read from its cache. Both lie inside the input tokens and never overlap. */
export type CacheTokens = { cacheWriteTokens?: number; cacheReadTokens?: number };

/** Only the reported parts, so that a call without them keeps its shape. */
export const cacheTokens = (from: CacheTokens): CacheTokens => ({
  ...(from.cacheWriteTokens ? { cacheWriteTokens: from.cacheWriteTokens } : {}),
  ...(from.cacheReadTokens ? { cacheReadTokens: from.cacheReadTokens } : {}),
});

/**
 * Settled cost from reported usage at the list price, or null (unknown). A
 * reported cache part has its own price where one is listed (CACHE_RATES), else
 * the input price, as an unreported one has.
 */
export function settledMicros(model: string, inputTokens: number, outputTokens: number, cache: CacheTokens = {}): bigint | null {
  const written = cache.cacheWriteTokens ?? 0, read = cache.cacheReadTokens ?? 0;
  if (![inputTokens, outputTokens, written, read].every(n => Number.isSafeInteger(n) && n >= 0) || written + read > inputTokens) return null;
  const entry = priceEntry(model);
  if (!entry) return null;
  // A listed higher tier applies to the whole call above its prompt threshold.
  const tier = Object.hasOwn(TIER_OVERRIDES, entry.key) ? TIER_OVERRIDES[entry.key] : null;
  const long = tier !== null && inputTokens > tier.aboveInputTokens;
  const input = long ? scale(tier.inputPerM) : entry.input;
  const output = long ? scale(tier.outputPerM) : entry.output;
  if (!input || !output) return null;
  const listed = Object.hasOwn(CACHE_RATES, entry.key) ? CACHE_RATES[entry.key] : null;
  const rates = long ? listed?.long : listed?.base;
  const writeRate = scale(rates?.writePerM ?? 0) ?? input, readRate = scale(rates?.readPerM ?? 0) ?? input;
  // One sum, rounded up once: three rounded parts could end above the hold.
  const prompt = BigInt(inputTokens - written - read) * input + BigInt(written) * writeRate + BigInt(read) * readRate;
  return cost(1n, prompt) + cost(BigInt(outputTokens), output);
}

/** From this prompt size on a client's cache count is looked at: providers cache from about here on, and below it little money is at stake. */
export const UNUSUAL_CACHE_FROM = 1_024;
/** Fewer tokens than this not read from the cache are unusual: the next turn of a chat adds the last answer and a new message. */
export const UNUSUAL_CACHE_REST = 8;

/**
 * A client's own count that says practically the whole prompt was read from the
 * cache and costs less for it. Not a share: in a long chat 99.9% is normal
 * (spend-policy.md has the numbers). Returns the price without the parts, or
 * null when there is nothing to mark. It never changes a price.
 */
export function unusualCacheRead(model: string, inputTokens: number, outputTokens: number, cache: CacheTokens): bigint | null {
  const read = cache.cacheReadTokens ?? 0;
  if (!read || inputTokens < UNUSUAL_CACHE_FROM || inputTokens - read >= UNUSUAL_CACHE_REST) return null;
  const counted = settledMicros(model, inputTokens, outputTokens, cache), without = settledMicros(model, inputTokens, outputTokens);
  return counted !== null && without !== null && counted < without ? without : null;
}
