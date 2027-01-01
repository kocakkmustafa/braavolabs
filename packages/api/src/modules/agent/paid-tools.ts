/**
 * BRA-227 PR-4b — the four paid tools (generate_image, generate_video, text_to_speech, web_research_deep): price constants, ONE pure
 * input normaliser per tool, the estimate built on it, and the hardened provider call.
 *
 * Rule: the estimate never falls below the MOST EXPENSIVE reading of the request the handler sends. Estimate and handler therefore
 * share the same normaliser (the handler sends the normalised value, the estimate prices it); a field of the wrong type is refused
 * (PaidInputError), never "clamped" into something else. A throw here is a refusal in the core (the call is not run, no card).
 *
 * PRICES: every figure below is a named constant and an UPPER-BOUND ESTIMATE. Image, video and speech: read on 2026-12-31 (sources
 * beside them), never tried with a real call. Research: NOT VERIFIED. All are verified before EXACT_ACTION_APPROVAL is opened
 * (and before the plan tier `paid` is opened, a founder decision). Nothing here runs while the flag is off.
 */
import { RESEARCH_LIMITS } from "../research/research-limits";
import { isDeniedBeforeSend } from "../../lib/egress-rules";

export class PaidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaidInputError";
  }
}

// ── models and price constants (USD, upper bounds) ──
/**
 * generate_image. gpt-image-2.6-flare costs 30 USD per million image tokens and 5 per million text tokens
 * (developers.openai.com/api/docs/pricing). OpenAI prints no table per size; its own example of 824 tokens is 0.0247 USD, which others
 * measured for 1024x1024 at quality "low", and less for the two wider sizes. 0.05 leaves room for twice that. The quality is always
 * named: without it the provider chooses, and "max" costs about eight times as much. Request form: OpenAI's own client, openai 7.83.0.
 */
export const IMAGE_MODEL = "gpt-image-2.6-flare";
export const IMAGE_QUALITY = "low";
export const IMAGE_PRICE_USD = 0.05;
/** A token is at least one byte, so the bytes of the text are never fewer than its tokens. */
export const IMAGE_TEXT_PRICE_USD_PER_BYTE = 5 / 1_000_000;
export const IMAGE_PROMPT_MAX_CHARS = 32_000;
export const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];
/** The size the handler sends when none (or an unknown one) was given. */
export const IMAGE_DEFAULT_SIZE: ImageSize = "1024x1024";
/** The names of the earlier model, still in stored prompts: the nearest size of today. */
const EARLIER_IMAGE_SIZES = new Map<string, ImageSize>([["1792x1024", "1536x1024"], ["1024x1792", "1024x1536"]]);
/**
 * generate_video. gen4_turbo costs 5 credits of 0.01 USD per second, at least 10 credits (docs.dev.runwayml.com/guides/pricing), what
 * the ended gen3a_turbo cost. It needs a picture to start from. For text alone Runway has gen4.5 at 12 credits per second: dearer, so it is
 * not asked for. Request form: Runway's own client, @runwayml/sdk 4.32.0.
 */
export const RUNWAY_VERSION = "2024-11-06";
export const VIDEO_MODEL = "gen4_turbo";
export const VIDEO_RATIO = "1280:720";
export const VIDEO_PRICE_USD_PER_SECOND = 0.05;
export const VIDEO_MIN_SECONDS = 2;
export const VIDEO_MAX_SECONDS = 10;
export const VIDEO_PROMPT_MAX_CHARS = 1000;
/** Used when no duration was given. */
export const VIDEO_DEFAULT_SECONDS = 5;
/**
 * text_to_speech. eleven_multilingual_v2 is the model ElevenLabs names for those that asked for its first ones (docs/changelog/2026/6/8);
 * it takes 10,000 characters. One character costs one credit: 0.08 USD per 1,000 in the list for the API (elevenlabs.io/pricing/api),
 * and more in some plans, where the customer's own rate counts. 0.30 is the rate lib/mediaPricing.ts names for the Creator plan and
 * covers both. Request form and sound formats: ElevenLabs' own client, @elevenlabs/elevenlabs-js 2.86.0.
 */
export const SPEECH_MODEL = "eleven_multilingual_v2";
/** 8 KB a second: 5000 characters of prose are about 3 MB. Every plan has this format. */
export const SPEECH_FORMAT = "mp3_44100_64";
/** 4 KB a second, for a text that is read out for long. The same client names a plan only for 192 kbit/s. */
export const SPEECH_LONG_FORMAT = "mp3_22050_32";
/** Per character (UTF-16 unit, `text.length`). */
export const SPEECH_PRICE_USD_PER_CHAR = 0.0003;
/** Longest text one call may carry; a longer text is refused (no card). */
export const SPEECH_MAX_CHARS = 5000;
/** Talia, one of the voices ElevenLabs keeps in place of its default ones, which end on 2026-12-31 (its help page "What are Default voices?"). */
export const SPEECH_DEFAULT_VOICE_ID = "OZ0L6eISlOejga3XjDFt";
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
/** The whole sound has to arrive in it. ElevenLabs' own client waits 240 s. */
export const SPEECH_TIMEOUT_MS = 120_000;
export const SPEECH_LONG_TIMEOUT_MS = 240_000;

const asRecord = (input: unknown): Record<string, unknown> => {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PaidInputError("input must be an object");
  return input as Record<string, unknown>;
};
const requireString = (v: unknown, field: string): string => {
  if (typeof v !== "string") throw new PaidInputError(`${field} must be a string`);
  return v;
};
const requirePrompt = (v: unknown): string => {
  const prompt = requireString(v, "prompt");
  if (!prompt.trim()) throw new PaidInputError("prompt is empty");
  return prompt;
};
const optionalString = (v: unknown, field: string): string | undefined => (v === undefined || v === null ? undefined : requireString(v, field));

// ── generate_image ──
export interface NormalizedImageInput { prompt: string; size: ImageSize }
/** `prompt` is the text that is sent, the style in it. */
export function normalizeImageInput(input: unknown): NormalizedImageInput {
  const i = asRecord(input);
  const style = optionalString(i.style, "style");
  const prompt = requirePrompt(i.prompt) + (style ? `. Style: ${style}` : "");
  if (prompt.length > IMAGE_PROMPT_MAX_CHARS) throw new PaidInputError(`prompt and style are longer than ${IMAGE_PROMPT_MAX_CHARS} characters`);
  const asked = optionalString(i.size, "size") ?? "";
  const size = IMAGE_SIZES.find((s) => s === asked) ?? EARLIER_IMAGE_SIZES.get(asked) ?? IMAGE_DEFAULT_SIZE;
  return { prompt, size };
}
export const estimateImageUsd = (input: unknown): number =>
  IMAGE_PRICE_USD + Buffer.byteLength(normalizeImageInput(input).prompt) * IMAGE_TEXT_PRICE_USD_PER_BYTE;

// ── generate_video ──
/** A picture goes into the request itself as text; Runway takes 5 MB of it (its client package, `promptImage`). */
export const VIDEO_PICTURE_MAX_CHARS = 5_000_000;
/** The picture the video starts with: a kept one (`mediaId`), or one at an address. Exactly one of the two. */
export type NormalizedVideoInput = { prompt: string; durationSec: number } & ({ imageUrl: string; mediaId?: undefined } | { mediaId: string; imageUrl?: undefined });
export function normalizeVideoInput(input: unknown): NormalizedVideoInput {
  const i = asRecord(input);
  const prompt = requirePrompt(i.prompt);
  if (prompt.length > VIDEO_PROMPT_MAX_CHARS) throw new PaidInputError(`prompt is longer than ${VIDEO_PROMPT_MAX_CHARS} characters`);
  const imageUrl = optionalString(i.imageUrl, "imageUrl") ?? "";
  const mediaId = optionalString(i.mediaId, "mediaId") ?? "";
  if (mediaId && imageUrl) throw new PaidInputError("give mediaId or imageUrl, not both");
  if (!mediaId && !/^(https:\/\/|data:image\/)/.test(imageUrl)) throw new PaidInputError("the video needs a picture to start with: the mediaId of a kept one, or its https address in imageUrl");
  let durationSec = VIDEO_DEFAULT_SECONDS;
  if (i.duration !== undefined && i.duration !== null) {
    if (typeof i.duration !== "number" || !Number.isFinite(i.duration)) throw new PaidInputError("duration must be a finite number");
    durationSec = Math.min(VIDEO_MAX_SECONDS, Math.max(VIDEO_MIN_SECONDS, Math.ceil(i.duration)));
  }
  return { prompt, durationSec, ...(mediaId ? { mediaId } : { imageUrl }) };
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

/** Letters of an alphabet, their marks and spaces. A digit, a sign or a capital can be a word of its own, a Chinese, Japanese or Korean character is a syllable or more. */
const QUICKLY_READ = /(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{Ll}\p{Lo}\p{M}\s]/gu;
/**
 * The form in which the sound of `text` fits into `maxBytes`: the usual one, or half its size when the text may be read out for too long.
 * Seconds per character are rounded up from a free speech program (espeak-ng, 2026-12-31, eleven languages): prose up to 0.1, digits up to
 * 0.56, the most for long numbers with commas between them. Not measured with ElevenLabs, so readProviderBytes still minds the size.
 */
export function speechForm(text: string, maxBytes: number): { format: string; timeoutMs: number } {
  const quick = text.match(QUICKLY_READ)?.join("").length ?? 0;
  const seconds = quick * 0.15 + (text.length - quick) * 0.6;
  return seconds * 8_000 > maxBytes
    ? { format: SPEECH_LONG_FORMAT, timeoutMs: SPEECH_LONG_TIMEOUT_MS }
    : { format: SPEECH_FORMAT, timeoutMs: SPEECH_TIMEOUT_MS };
}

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

/**
 * The bytes of an accepted answer. Of a larger one the first `maxBytes`, marked `cut`: an MP3 can be played up to where it ends.
 * Broken off or late: UNKNOWN (the provider may have charged).
 */
export async function readProviderBytes(response: Response, maxBytes: number): Promise<{ ok: true; bytes: Buffer<ArrayBuffer>; cut: boolean } | { ok: false; failure: ProviderFailure }> {
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of response.body ?? []) {
      parts.push(part);
      size += part.byteLength;
      // leaving the loop cancels the rest of the answer
      if (size > maxBytes) break;
    }
  } catch {
    return { ok: false, failure: { status: "UNKNOWN", error: "the provider's answer could not be read" } };
  }
  return { ok: true, bytes: Buffer.concat(parts, Math.min(size, maxBytes)), cut: size > maxBytes };
}
