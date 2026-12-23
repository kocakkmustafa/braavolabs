// MAL-02 (BRA-426): the consent a person gave to a run's cost quote, kept on the run.
//
// run-cost-quote.ts builds and checks a quote without any I/O; this file reads the facts for it, stores the approved
// quote in the transaction that creates the run, shows it in the run detail and lets the worker refuse a run whose
// "verified" limit no longer holds. Everything here runs only with RUN_COST_CONSENT on.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import type { JobBudget } from "../run/job-budget";
import {
  checkRunCostConsent, providerBoundRisks, QUOTE_WINDOW_MS, quoteRunCost, RunCostQuoteError,
  type RunCostQuote, type RunCostQuoteInput, type RunCostSubject,
} from "./run-cost-quote";

type Actor = { tenantId: string; userId: string };

/** Every provider the tenant's runs can use: provider and base URL only, never key material. */
export async function tenantProviderRisks(tenantId: string): Promise<string[]> {
  const [links, memberKeys] = await Promise.all([
    prisma.userAIConfig.findMany({ where: { tenantId }, select: { provider: true, baseUrl: true } }),
    prisma.memberProviderKey.findMany({ where: { tenantId }, select: { provider: true } }),
  ]);
  return providerBoundRisks([...links, ...memberKeys]);
}

async function facts(actor: Actor, subject: RunCostSubject, jobBudget: JobBudget | null | undefined): Promise<RunCostQuoteInput> {
  return {
    ...subject, tenantId: actor.tenantId, userId: actor.userId, jobBudget: jobBudget ?? null,
    spendCapOn: process.env.PROVIDER_SPEND_CAP === "true",
    providerRisks: await tenantProviderRisks(actor.tenantId),
  };
}

function quoteAt(input: RunCostQuoteInput, now: number): RunCostQuote {
  try {
    return quoteRunCost({ ...input, now });
  } catch (err) {
    if (err instanceof RunCostQuoteError) throw new AppError(400, `Invalid budget: ${err.message}`);
    throw err;
  }
}

/** The quote for this person, subject (a pipeline revision or a plan card) and job budget. */
export async function readRunCostQuote(actor: Actor, subject: RunCostSubject, jobBudget: JobBudget | null | undefined): Promise<RunCostQuote> {
  return quoteAt(await facts(actor, subject, jobBudget), Date.now());
}

/**
 * The approved quote, or a refusal that carries the current one. Call before the quota claim and before any Run.
 * A quote of the validity window before this one still counts; its facts are read now, so any change makes it stale.
 */
export async function requireRunCostConsent(actor: Actor, subject: RunCostSubject, jobBudget: JobBudget | null | undefined,
  raw: unknown): Promise<RunCostQuote> {
  const input = await facts(actor, subject, jobBudget);
  const now = Date.now();
  const quote = quoteAt(input, now);
  const previous = quoteAt(input, now - QUOTE_WINDOW_MS);
  const given = (raw as { quoteId?: unknown } | null | undefined)?.quoteId === previous.quoteId ? previous : quote;
  const verdict = checkRunCostConsent(given, raw);
  if (!verdict.ok) {
    throw new AppError(verdict.code === "cost-consent-invalid" ? 400 : 409,
      "Confirm the run's cost limit before starting.", { quote }, verdict.code);
  }
  return given;
}

/** In the transaction that creates the run: no run without its consent, no consent without its run. */
export async function storeRunCostConsent(tx: Prisma.TransactionClient, actor: Actor, runId: string, quote: RunCostQuote): Promise<void> {
  await tx.runCostConsent.create({
    data: {
      runId, tenantId: actor.tenantId, userId: actor.userId, quoteId: quote.quoteId, status: quote.status,
      upperBoundUsd: quote.upperBoundUsd, taskBudgetUsd: quote.taskBudgetUsd,
    },
    select: { runId: true },
  });
}

export interface RunCostConsentView {
  status: string;
  /** null = approved without a verified limit. Never zero. */
  upperBoundUsd: string | null;
  taskBudgetUsd: string | null;
  consentedAt: string;
}

/** null = no recorded consent (an older run, or a start without a person). */
export async function readRunCostConsent(tenantId: string, runId: string): Promise<RunCostConsentView | null> {
  const row = await prisma.runCostConsent.findFirst({
    where: { runId, tenantId },
    select: { status: true, upperBoundUsd: true, taskBudgetUsd: true, consentedAt: true },
  });
  return row && {
    status: row.status,
    upperBoundUsd: row.upperBoundUsd?.toFixed(6) ?? null,
    taskBudgetUsd: row.taskBudgetUsd?.toFixed(6) ?? null,
    consentedAt: row.consentedAt.toISOString(),
  };
}

/**
 * Worker side, before any step. A person approved a verified limit; if what made it hold is gone (the cap switch, or a
 * provider that can pass its hold was added since), the run must not spend under that approval. A retry or a resume
 * passes here again. Consent to an unverified or missing limit promises nothing and is not checked.
 */
export async function costConsentRefusal(tenantId: string, runId: string): Promise<"cost-limit-not-enforced" | null> {
  // The worker is system scoped, and this table shows no row without a tenant: unscoped, every run would pass.
  return runWithTenant(tenantId, async () => {
    const row = await prisma.runCostConsent.findFirst({ where: { runId, tenantId }, select: { status: true } });
    if (row?.status !== "verified") return null;
    if (process.env.PROVIDER_SPEND_CAP !== "true") return "cost-limit-not-enforced";
    return (await tenantProviderRisks(tenantId)).length ? "cost-limit-not-enforced" : null;
  });
}
