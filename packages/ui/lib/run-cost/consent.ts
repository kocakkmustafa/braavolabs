/**
 * MAL-02: a person approves the exact cost limit before a run starts (web side of the contract).
 *
 * There is no switch and no extra request here: the start is sent as always. Only when the server refuses it with 409
 * `cost-consent-required` or `cost-consent-stale` (nothing was started) is the quote in that answer shown, and only an
 * explicit approval sends the start again, with exactly the quote id and amount that were shown. An unknown limit is
 * `null` and is never shown or sent as zero; amounts are decimal strings and never become floats.
 */
export const RUN_COST_QUOTE_VERSION = "run-cost-quote.v1";

export type CostBoundStatus = "verified" | "unverified" | "unbounded";
/** What the person wants to start: a pipeline, or a plan card (its pipeline does not exist yet). */
export type CostSubject = { pipelineId: string } | { planHash: string };

export interface RunCostQuote {
  status: CostBoundStatus;
  /** Decimal USD string with 6 places, only when status is "verified". */
  upperBoundUsd: string | null;
  taskBudgetUsd: string | null;
  unverifiedReasons: string[];
  quoteId: string;
  /** Epoch ms on this computer's clock: OFFER_MS after the offer arrived. */
  validUntil: number;
}
export interface CostConsent {
  quoteId: string;
  upperBoundUsd: string | null;
}

/**
 * How long an offer stays open here: the least the server gives one (it accepts a quote for 5 to 10 minutes). Counted from
 * the arrival, never against the server's own `validUntil`, so that a wrong computer clock cannot block an approval. The
 * server decides: an offer that ran out there comes back as a new one.
 */
export const OFFER_MS = 5 * 60_000;
/** Starts `run.error`, and stands in a refused retry, when a run's approved limit is no longer enforced. */
export const isLimitLost = (from: unknown): boolean => {
  const text = from instanceof Error ? from.message : from;
  return typeof text === "string" && text.includes("cost-limit-not-enforced");
};

const DECIMAL = /^\d{1,12}\.\d{6}$/;
const QUOTE_ID = /^[0-9a-f]{64}$/;
const REASON = /^[a-z0-9][a-z0-9-]{0,80}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isAmount = (v: unknown): v is string => typeof v === "string" && DECIMAL.test(v);
const isoTime = (v: unknown): number | null => {
  if (typeof v !== "string" || !ISO_TIME.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

/** Strict parse: an answer that is off the contract or about something else is rejected (null), never repaired. */
export function parseRunCostQuote(raw: unknown, subject: CostSubject, arrivedAt = Date.now()): RunCostQuote | null {
  if (!isObj(raw) || raw.version !== RUN_COST_QUOTE_VERSION) return null;
  if ("planHash" in subject) {
    if (!subject.planHash || raw.pipelineId !== null || raw.planHash !== subject.planHash) return null;
  } else if (!subject.pipelineId || raw.pipelineId !== subject.pipelineId || (raw.planHash ?? null) !== null) return null;
  const { status, quoteId, upperBoundUsd: upper, taskBudgetUsd: budget, enforcedBy, unverifiedReasons: reasons } = raw;
  if (typeof quoteId !== "string" || !QUOTE_ID.test(quoteId) || isoTime(raw.validUntil) === null) return null;
  if (!Array.isArray(reasons) || reasons.length > 32 || !reasons.every((r): r is string => typeof r === "string" && REASON.test(r))) {
    return null;
  }
  // Status and amounts must agree; a mixed answer is not an offer.
  const agrees =
    status === "verified"
      ? isAmount(upper) && budget === upper && enforcedBy === "provider-spend-cap" && reasons.length === 0
      : status === "unverified"
        ? upper === null && isAmount(budget) && enforcedBy === null && reasons.length > 0
        : status === "unbounded" && upper === null && budget === null && enforcedBy === null && reasons.length === 0;
  if (!agrees) return null;
  return {
    status: status as CostBoundStatus,
    upperBoundUsd: upper as string | null,
    taskBudgetUsd: budget as string | null,
    unverifiedReasons: [...reasons],
    quoteId,
    validUntil: arrivedAt + OFFER_MS,
  };
}

/**
 * "1234.500000" as "USD 1,234.50" with the locale's own separators, by string arithmetic only: nothing is rounded, and a
 * decimal point is never mistaken for a thousands separator.
 */
export function formatUsdAmount(value: string, locale: string): string {
  if (!DECIMAL.test(value)) throw new Error("Invalid USD amount");
  const [whole, fraction] = value.split(".");
  let group = ",";
  let decimal = ".";
  try {
    const parts = new Intl.NumberFormat(locale, { numberingSystem: "latn", useGrouping: true }).formatToParts(12345.6);
    group = parts.find((p) => p.type === "group")?.value ?? group;
    decimal = parts.find((p) => p.type === "decimal")?.value ?? decimal;
  } catch {
    /* unknown locale: keep the ASCII separators */
  }
  const digits = whole.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+$)/g, group);
  return `USD ${digits}${decimal}${fraction.replace(/0+$/, "").padEnd(2, "0")}`;
}

const REASON_KEYS: Readonly<Record<string, string>> = {
  "spend-cap-off": "capOff",
  "provider-google-price-unconfirmed": "google",
  "provider-deepseek-output-may-exceed-max-tokens": "deepseek",
  "provider-custom-endpoint-unmetered": "custom",
  "provider-local-remote-base-url": "localRemote",
  "provider-unknown": "unknownProvider",
  "provider-proxy-base-url": "proxy",
};
/** Message keys (`app.runCost.reason.*`) without repeats; a code this version does not know becomes "other". */
export const reasonKeys = (codes: readonly string[]): string[] => [
  ...new Set(codes.map((c) => (Object.hasOwn(REASON_KEYS, c) ? REASON_KEYS[c] : "other"))),
];

export type CostRefusal = { reason: "required" | "stale"; quote: RunCostQuote } | { reason: "malformed" };

/** The server's consent refusal, or null when the error is about something else. */
export function readCostRefusal(error: unknown, subject: CostSubject, arrivedAt = Date.now()): CostRefusal | null {
  const e = error as { status?: unknown; code?: unknown; costQuote?: unknown } | null | undefined;
  if (e?.status === 400 && e.code === "cost-consent-invalid") return { reason: "malformed" };
  if (e?.status !== 409 || (e.code !== "cost-consent-required" && e.code !== "cost-consent-stale")) return null;
  const quote = parseRunCostQuote(e.costQuote, subject, arrivedAt);
  return quote ? { reason: e.code === "cost-consent-stale" ? "stale" : "required", quote } : { reason: "malformed" };
}

/** Nothing was started: the person said no, left, or the server's offer could not be read. Not a failure. */
export class CostConsentStopped extends Error {
  constructor(readonly reason: "cancelled" | "malformed") {
    super("The run was not started.");
    this.name = "CostConsentStopped";
  }
}

export interface ConsentStart<T> {
  subject: CostSubject;
  /** The start request. The first call gets no consent and must be the request as it always was. */
  send: (consent?: CostConsent) => Promise<T>;
  /** Shows the quote. True only after an explicit approval of exactly this quote. */
  ask: (quote: RunCostQuote, stale: boolean) => Promise<boolean>;
  now?: () => number;
}

/** Start, and only on a consent refusal: ask, then start again once per approval. Other errors pass through unchanged. */
export async function startWithCostConsent<T>({ subject, send, ask, now = Date.now }: ConsentStart<T>): Promise<T> {
  let consent: CostConsent | undefined;
  for (;;) {
    try {
      return await (consent ? send(consent) : send());
    } catch (error) {
      const refusal = readCostRefusal(error, subject, now());
      if (!refusal) throw error;
      if (refusal.reason === "malformed") throw new CostConsentStopped("malformed");
      const { quote } = refusal;
      if (!(await ask(quote, refusal.reason === "stale")) || now() >= quote.validUntil) throw new CostConsentStopped("cancelled");
      consent = { quoteId: quote.quoteId, upperBoundUsd: quote.upperBoundUsd };
    }
  }
}

export interface RecordedCostConsent {
  /** null = approved without a verified limit, never zero. */
  upperBoundUsd: string | null;
  consentedAt: string;
}

/** `costConsent` of GET /runs/:id. Absent, null or off the contract = null: nothing is claimed. */
export function parseRecordedConsent(raw: unknown): RecordedCostConsent | null {
  if (!isObj(raw) || isoTime(raw.consentedAt) === null) return null;
  const upper = raw.upperBoundUsd;
  const agrees =
    raw.status === "verified" ? isAmount(upper) : (raw.status === "unverified" || raw.status === "unbounded") && upper === null;
  return agrees ? { upperBoundUsd: upper as string | null, consentedAt: raw.consentedAt as string } : null;
}
