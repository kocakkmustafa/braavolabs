/**
 * BRA-227 PR-4b — the four paid tools (generate_image, generate_video, text_to_speech, web_research_deep): price constants, ONE pure
 * input normaliser per tool, the estimate built on it, and the hardened provider call.
 *
 * Rule: the estimate never falls below the MOST EXPENSIVE reading of the request the handler sends. Estimate and handler therefore
 * share the same normaliser (the handler sends the normalised value, the estimate prices it); a field of the wrong type is refused
 * (PaidInputError), never "clamped" into something else. A throw here is a refusal in the core (the call is not run, no card).
 *
 * PRICES: every figure below is a named constant and an UPPER-BOUND ESTIMATE. The provider list prices are NOT VERIFIED; they are
 * verified before EXACT_ACTION_APPROVAL is opened (and before the plan tier `paid` is opened, a founder decision). Nothing here
 * runs while the flag is off.
 */
import { RESEARCH_LIMITS } from "../research/research-limits";
import { isDeniedBeforeSend } from "../../lib/egress-rules";

export class PaidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaidInputError";
  }
}

// ── price constants (USD; tahmini üst sınır; liste fiyatı DOĞRULANMADI, bayraktan önce doğrulanır) ──
/** generate_image (dall-e-3): per image by size. The handler sends no quality field; these are the higher (HD) figures. */
export const IMAGE_PRICE_USD_BY_SIZE = Object.freeze({ "1024x1024": 0.08, "1792x1024": 0.12, "1024x1792": 0.12 } as const);
export type ImageSize = keyof typeof IMAGE_PRICE_USD_BY_SIZE;
/** The size the handler sends when none (or an unknown one) was given. */
export const IMAGE_DEFAULT_SIZE: ImageSize = "1024x1024";
/** A missing or unknown size is priced at the most expensive known size. */
export const IMAGE_MAX_PRICE_USD = Math.max(...Object.values(IMAGE_PRICE_USD_BY_SIZE));
/** generate_video (gen3a_turbo): per second of video. */
export const VIDEO_PRICE_USD_PER_SECOND = 0.1;
export const VIDEO_MIN_SECONDS = 4;
export const VIDEO_MAX_SECONDS = 16;
/** What the handler used before when no duration was given. */
export const VIDEO_DEFAULT_SECONDS = 5;
/** text_to_speech (ElevenLabs): per character (UTF-16 unit, `text.length`). */
export const SPEECH_PRICE_USD_PER_CHAR = 0.0003;
/** Longest text one call may carry; a longer text is refused (no card). */
export const SPEECH_MAX_CHARS = 5000;
export const SPEECH_DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM"; // Rachel
const VOICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** web_research_deep: the session cap is soft (a round can overshoot it), so the estimate is the clamped cap times this (BRA-340). */
export const RESEARCH_ESTIMATE_MULTIPLIER = 1.5;

/**
 * r2 (R2): the ONE estimate of a paid call (card amount, action digest, reserve) is whole cents, rounded UP: a multiple of 10 000
 * micro-dollars, at least 0.01 USD. The card column keeps two decimals, so a finer number would show the human LESS than it reserves.
 * Never rounds down. Integer arithmetic only (no float division).
 */
export const PAID_ESTIMATE_STEP_MICROS = 10_000;
export function roundPaidEstimateMicros(micros: number): number {
  const rest = micros % PAID_ESTIMATE_STEP_MICROS;
  const up = rest === 0 ? micros : micros - rest + PAID_ESTIMATE_STEP_MICROS;
  return Math.max(PAID_ESTIMATE_STEP_MICROS, up);
}

// ── provider call timeouts (ms) ──
export const IMAGE_TIMEOUT_MS = 90_000;
export const VIDEO_TIMEOUT_MS = 30_000;
export const SPEECH_TIMEOUT_MS = 60_000;

const asRecord = (input: unknown): Record<string, unknown> => {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PaidInputError("input must be an object");
  return input as Record<string, unknown>;
};
const requireString = (v: unknown, field: string): string => {
  if (typeof v !== "string") throw new PaidInputError(`${field} must be a string`);
  return v;
};
const optionalString = (v: unknown, field: string): string | undefined => (v === undefined || v === null ? undefined : requireString(v, field));

// ── generate_image ──
export interface NormalizedImageInput { prompt: string; style?: string; size: ImageSize | null }
export function normalizeImageInput(input: unknown): NormalizedImageInput {
  const i = asRecord(input);
  const prompt = requireString(i.prompt, "prompt");
  const style = optionalString(i.style, "style");
  let size: ImageSize | null = null;
  if (i.size !== undefined && i.size !== null) {
    const s = requireString(i.size, "size");
    size = Object.prototype.hasOwnProperty.call(IMAGE_PRICE_USD_BY_SIZE, s) ? (s as ImageSize) : null;
  }
  return { prompt, ...(style !== undefined ? { style } : {}), size };
}
export const estimateImageUsd = (input: unknown): number => {
  const n = normalizeImageInput(input);
  return n.size === null ? IMAGE_MAX_PRICE_USD : IMAGE_PRICE_USD_BY_SIZE[n.size];
};

// ── generate_video ──
export interface NormalizedVideoInput { prompt: string; durationSec: number; imageUrl?: string }
export function normalizeVideoInput(input: unknown): NormalizedVideoInput {
  const i = asRecord(input);
  const prompt = requireString(i.prompt, "prompt");
  const imageUrl = optionalString(i.imageUrl, "imageUrl");
  let durationSec = VIDEO_DEFAULT_SECONDS;
  if (i.duration !== undefined && i.duration !== null) {
    if (typeof i.duration !== "number" || !Number.isFinite(i.duration)) throw new PaidInputError("duration must be a finite number");
    durationSec = Math.min(VIDEO_MAX_SECONDS, Math.max(VIDEO_MIN_SECONDS, Math.ceil(i.duration)));
  }
  return { prompt, durationSec, ...(imageUrl !== undefined ? { imageUrl } : {}) };
}
export const estimateVideoUsd = (input: unknown): number => normalizeVideoInput(input).durationSec * VIDEO_PRICE_USD_PER_SECOND;

// ── text_to_speech ──
export interface NormalizedSpeechInput { text: string; voiceId: string }
export function normalizeSpeechInput(input: unknown): NormalizedSpeechInput {
  const i = asRecord(input);
  const text = requireString(i.text, "text");
  if (text.length === 0) throw new PaidInputError("text is empty");
  if (text.length > SPEECH_MAX_CHARS) throw new PaidInputError(`text is longer than ${SPEECH_MAX_CHARS} characters`);
  const voice = optionalString(i.voiceId, "voiceId");
  // the voice id goes into the request path: only a plain id is accepted ("../x", slashes, query strings are refused)
  if (voice !== undefined && voice !== "" && !VOICE_ID_PATTERN.test(voice)) throw new PaidInputError("voiceId is malformed");
  return { text, voiceId: voice ? voice : SPEECH_DEFAULT_VOICE_ID };
}
export const estimateSpeechUsd = (input: unknown): number => normalizeSpeechInput(input).text.length * SPEECH_PRICE_USD_PER_CHAR;

// ── web_research_deep ──
export interface NormalizedResearchInput { query: string; maxCostUsd: number | undefined }
export function normalizeResearchInput(input: unknown): NormalizedResearchInput {
  const i = asRecord(input);
  const query = requireString(i.query, "query");
  let maxCostUsd: number | undefined;
  if (i.maxCostUsd !== undefined && i.maxCostUsd !== null) {
    if (typeof i.maxCostUsd !== "number" || !Number.isFinite(i.maxCostUsd)) throw new PaidInputError("maxCostUsd must be a finite number");
    const L = RESEARCH_LIMITS.maxCostUsd;
    maxCostUsd = Math.min(L.max, Math.max(L.min, i.maxCostUsd));
  }
  return { query, maxCostUsd };
}
export const estimateResearchUsd = (input: unknown): number =>
  (normalizeResearchInput(input).maxCostUsd ?? RESEARCH_LIMITS.maxCostUsd.default) * RESEARCH_ESTIMATE_MULTIPLIER;

// ── hardened provider call ──
/** What a paid handler returns when the call did not complete: a status and a FIXED short class, never provider text. */
export interface ProviderFailure { status: "FAILED" | "UNKNOWN"; error: string; httpStatus?: number }

export type ProviderCall = { ok: true; response: Response } | { ok: false; failure: ProviderFailure };

/**
 * One provider request with a timeout. Three classes: the answer came (ok) · the provider REFUSED (HTTP error → FAILED, status code only)
 * · it is UNDECIDED (timeout, dropped connection → UNKNOWN: the provider may have charged). The provider's error body, the raw error
 * message, the key and the request headers are never returned or logged.
 */
export async function callProvider(url: string, init: RequestInit, timeoutMs: number): Promise<ProviderCall> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    // The egress rules refused it before anything was sent: not undecided. The
    // executor needs the marked error itself to release the estimate.
    if (isDeniedBeforeSend(err)) throw err;
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return { ok: false, failure: { status: "UNKNOWN", error: timedOut ? "the provider did not answer in time" : "the connection to the provider was lost" } };
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* the body is not needed */ }
    // r2 (R3): HTTP 500+ and 408 leave the provider side undecided (a gateway or timeout answer: the work may have been done and charged)
    // -> UNKNOWN; every other error (4xx, 429 included) is a refusal -> FAILED. Neither class is ever retried here.
    if (response.status >= 500 || response.status === 408) {
      return { ok: false, failure: { status: "UNKNOWN", error: `the provider may have done the work (HTTP ${response.status})`, httpStatus: response.status } };
    }
    return { ok: false, failure: { status: "FAILED", error: `the provider refused the request (HTTP ${response.status})`, httpStatus: response.status } };
  }
  return { ok: true, response };
}

/** The JSON body of an accepted answer. Unreadable → UNKNOWN (the provider may have charged); a body with an `error` field → FAILED. */
export async function readProviderJson(response: Response): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; failure: ProviderFailure }> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, failure: { status: "UNKNOWN", error: "the provider's answer could not be read" } };
  }
  const obj = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  if (obj.error) return { ok: false, failure: { status: "FAILED", error: "the provider reported an error" } };
  return { ok: true, data: obj };
}
