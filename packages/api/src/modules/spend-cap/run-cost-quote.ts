// MAL-02 (BRA-426): pre-run cost quote and explicit consent.
//
// Before a manual run starts, the server states the upper limit of what the
// run may spend on the customer's own provider keys, and the start request
// must echo that exact quote back as consent. See spend-policy.md, "Pre-run
// quote and consent (MAL-02)".
//
// What counts as a verified upper limit: the customer's task budget (the job
// budget's maxUsd for this run), and only while PROVIDER_SPEND_CAP is on. In
// that mode every metered provider call takes a worst-case hold against the
// run's job scope before anything is sent (MAL-01 spend store), so the run's
// provider spend stays within the budget. That holds only for providers whose
// reported usage covers what they bill and never passes the worst-case hold: a
// tenant that can route to any other (BOUND_UNSAFE_PROVIDERS, a proxy base URL)
// gets an unverified figure with the reasons. With the cap flag off the budget
// is checked only after each step, so it is unverified too. Without a task budget there is no upper limit: the quote
// says so (null), and null is never shown or counted as zero.
import crypto from "node:crypto";
import { z } from "zod";
import type { JobBudget } from "../run/job-budget";

export const RUN_COST_QUOTE_VERSION = "run-cost-quote.v1" as const;

/** OFF by default. With it on, POST /pipelines/:id/run needs matching consent. */
export function runCostConsentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RUN_COST_CONSENT === "true";
}

/**
 * verified: a task budget enforced before every metered call (cap flag on,
 *   every provider the tenant can route to reports complete usage).
 * unverified: a task budget exists but cannot be guaranteed; see reasons.
 * unbounded: no task budget, so no upper limit exists. Never zero.
 */
export type RunCostBoundStatus = "verified" | "unverified" | "unbounded";

export interface RunCostQuote {
  version: typeof RUN_COST_QUOTE_VERSION;
  /** null for a plan card: its pipeline is created by the start. */
  pipelineId: string | null;
  /** Only for a plan card. */
  planHash?: string;
  status: RunCostBoundStatus;
  /** Decimal USD string with 6 places, only when status is "verified". */
  upperBoundUsd: string | null;
  /** The customer's task budget as set, verified or not; null when none. */
  taskBudgetUsd: string | null;
  /** The mechanism that makes the bound hold, or null. */
  enforcedBy: "provider-spend-cap" | null;
  /** Why a set task budget is not a verified bound; empty otherwise. */
  unverifiedReasons: string[];
  /** Binds consent to this exact quote, person, pipeline revision (or plan) and validity window. */
  quoteId: string;
  /** The start accepts this quote until then (ISO time); later it answers with a fresh one. */
  validUntil: string;
}

/** A quote id lives in the window it was made in and the next one: accepted for at least 5 and at most 10 minutes. */
export const QUOTE_WINDOW_MS = 5 * 60_000;

/** What starts: a pipeline revision (any edit makes earlier consent stale) or a plan card, which has no pipeline yet. */
export type RunCostSubject = { pipelineId: string; pipelineUpdatedAt: Date } | { planHash: string };

export type RunCostQuoteInput = RunCostSubject & {
  tenantId: string;
  userId: string;
  /** The job budget the run would be created with (after playbook replay rules). */
  jobBudget: JobBudget | null;
  spendCapOn: boolean;
  /** providerBoundRisks() over every provider the tenant's runs can use. */
  providerRisks: readonly string[];
  /** Milliseconds; default now. */
  now?: number;
};

/**
 * Providers whose billed amount can pass the worst-case hold or the usage they
 * report (spend-policy.md, remaining gap 6), and tenant endpoints we do not
 * meter. Any of them makes a task budget unverifiable. GOOGLE: thinking tokens
 * are counted (ai-client.ts, callGoogle), but Google charges more above a prompt
 * size for some models, our Gemini rows hold the lower price only, and its price
 * page no longer lists those models. Remove it here only together with confirmed
 * rows and tiers (route-policy.ts, TIER_OVERRIDES).
 */
export const BOUND_UNSAFE_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  GOOGLE: "provider-google-price-unconfirmed",
  DEEPSEEK: "provider-deepseek-output-may-exceed-max-tokens",
  CUSTOM: "provider-custom-endpoint-unmetered",
});
const LOCAL_ENDPOINTS = new Set(["OLLAMA", "LMSTUDIO"]);
/** Endpoints whose address a handoff can carry; a cloud target always uses the tenant's own link. */
export const HANDOFF_ADDRESS_PROVIDERS: ReadonlySet<string> = new Set([...LOCAL_ENDPOINTS, "CUSTOM"]);

/** Loopback, RFC 1918, link-local, ULA or `.local`; anything unparsable is not private. */
function privateHost(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1") return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * Reasons from the tenant's provider rows (tenant links and member keys). A
 * cloud row with its own base URL is a proxy whose billing our price table
 * does not describe. Unknown provider names fail closed.
 */
export function providerBoundRisks(rows: readonly { provider: string; baseUrl?: string | null }[]): string[] {
  const risks = new Set<string>();
  for (const row of rows) {
    const provider = String(row.provider);
    if (Object.hasOwn(BOUND_UNSAFE_PROVIDERS, provider)) risks.add(BOUND_UNSAFE_PROVIDERS[provider]);
    else if (LOCAL_ENDPOINTS.has(provider)) {
      // Local only while it points at this machine or a private network; a
      // public host may be a paid service we neither price nor meter.
      if (typeof row.baseUrl === "string" && row.baseUrl.trim() && !privateHost(row.baseUrl)) {
        risks.add("provider-local-remote-base-url");
      }
    } else if (!KNOWN_CLOUD.has(provider)) risks.add("provider-unknown");
    else if (typeof row.baseUrl === "string" && row.baseUrl.trim()) risks.add("provider-proxy-base-url");
  }
  return [...risks].sort();
}
const KNOWN_CLOUD = new Set(["ANTHROPIC", "OPENAI", "MISTRAL", "GROQ", "OPENROUTER", "KIMI", "QWEN", "CEREBRAS", "ZHIPU"]);

export class RunCostQuoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunCostQuoteError";
  }
}

/** Same rounding as the spend store's limit reader (Math.round to micro-USD). */
function budgetMicros(value: unknown): bigint | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new RunCostQuoteError("Invalid task budget");
  const micros = Math.round(value * 1e6);
  if (!Number.isSafeInteger(micros)) throw new RunCostQuoteError("Invalid task budget");
  return BigInt(micros);
}

export function formatMicrosUsd(micros: bigint): string {
  if (micros < 0n) throw new RunCostQuoteError("Negative amount");
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, "0");
  return `${whole}.${frac}`;
}

export function quoteRunCost(input: RunCostQuoteInput): RunCostQuote {
  const { tenantId, userId, jobBudget, spendCapOn, providerRisks, now = Date.now() } = input;
  const plan = "planHash" in input ? input.planHash : null;
  const pipelineId = "planHash" in input ? null : input.pipelineId;
  const revision = "planHash" in input ? null : input.pipelineUpdatedAt;
  const subject = plan ? ["plan", plan]
    : pipelineId && revision instanceof Date && !Number.isNaN(revision.getTime()) ? [pipelineId, revision.toISOString()] : null;
  if (!tenantId || !userId || !subject || !Number.isSafeInteger(now) || now < 0) {
    throw new RunCostQuoteError("Incomplete quote input");
  }
  if (!Array.isArray(providerRisks) || providerRisks.some((r) => typeof r !== "string")) {
    throw new RunCostQuoteError("Incomplete quote input");
  }
  const budget = budgetMicros(jobBudget?.maxUsd);
  const taskBudgetUsd = budget === null ? null : formatMicrosUsd(budget);
  const unverifiedReasons = budget === null ? [] : [...(spendCapOn === true ? [] : ["spend-cap-off"]), ...[...providerRisks].sort()];
  const status: RunCostBoundStatus = budget === null ? "unbounded" : unverifiedReasons.length ? "unverified" : "verified";
  const upperBoundUsd = status === "verified" ? taskBudgetUsd : null;
  const enforcedBy = status === "verified" ? ("provider-spend-cap" as const) : null;
  const window = Math.floor(now / QUOTE_WINDOW_MS);
  const validUntil = new Date((window + 2) * QUOTE_WINDOW_MS).toISOString();
  const quoteId = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        RUN_COST_QUOTE_VERSION,
        tenantId,
        userId,
        ...subject,
        window,
        status,
        upperBoundUsd,
        taskBudgetUsd,
        enforcedBy,
        unverifiedReasons,
      ]),
    )
    .digest("hex");
  return { version: RUN_COST_QUOTE_VERSION, pipelineId, ...(plan ? { planHash: plan } : {}), status, upperBoundUsd, taskBudgetUsd,
    enforcedBy, unverifiedReasons, quoteId, validUntil };
}

/**
 * The client's consent: the quote id it showed and the exact upper bound it
 * showed. upperBoundUsd must be present; null means the person approved a run
 * with no upper limit, and it never matches a "0.000000" bound or vice versa.
 */
export const RunCostConsentSchema = z
  .object({
    quoteId: z.string().regex(/^[0-9a-f]{64}$/),
    upperBoundUsd: z.union([z.string().regex(/^\d{1,12}\.\d{6}$/), z.null()]),
  })
  .strict();
export type RunCostConsent = z.infer<typeof RunCostConsentSchema>;

export type ConsentVerdict =
  | { ok: true; consent: RunCostConsent }
  | { ok: false; code: "cost-consent-required" | "cost-consent-invalid" | "cost-consent-stale" };

export function checkRunCostConsent(quote: RunCostQuote, raw: unknown): ConsentVerdict {
  if (raw === undefined || raw === null) return { ok: false, code: "cost-consent-required" };
  const parsed = RunCostConsentSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "cost-consent-invalid" };
  const consent = parsed.data;
  if (consent.quoteId !== quote.quoteId || consent.upperBoundUsd !== quote.upperBoundUsd) {
    return { ok: false, code: "cost-consent-stale" };
  }
  return { ok: true, consent };
}
