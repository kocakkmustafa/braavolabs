// SOH-09 b: the digest's own ceiling on every run of a digest pipeline, whatever
// started it (manual, webhook, retry, step rerun). Applied where execution
// starts, not where a run is created, so no entry point can miss it.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { parseJobBudget } from "../run/job-budget";
import { isHierarchicalPipeline } from "../run/retry";
import { microsToUsd, parseDigestConfig } from "./digest-limit";

export type DigestRunBudget =
  | { kind: "keep" }
  | { kind: "bound"; jobBudget: Prisma.InputJsonObject }
  /** Malformed marker or job budget: a digest never runs unbounded. */
  | { kind: "refuse" };

/** What the ceiling does to a run's job budget. Only ever narrows `maxUsd`. Pure. */
export function digestRunBudget(config: unknown, jobBudget: unknown): DigestRunBudget {
  const digest = parseDigestConfig(config);
  if (digest === null) return { kind: "keep" };
  if (digest === false) return { kind: "refuse" };
  if (digest.maxCostMicros === null) return { kind: "keep" };
  const parsed = parseJobBudget(jobBudget);
  // Unreadable job budget: nothing to narrow. Refused here, because a manager loop starts before any governance check.
  if (!parsed.ok) return { kind: "refuse" };
  const ceiling = microsToUsd(digest.maxCostMicros);
  if (parsed.budget?.maxUsd !== undefined && parsed.budget.maxUsd <= ceiling) return { kind: "keep" };
  return { kind: "bound", jobBudget: { ...parsed.budget, maxUsd: ceiling } };
}

/** Why a digest run must not execute; `null` from the functions below = go on. */
export type DigestRefusal = { reason: "digest_invalid" | "digest_ceiling_unenforced" | "digest_ceiling_not_stored"; error: string };

/**
 * A manager and its workers run in loops that read the job budget only through
 * the provider spend cap. With the cap off each loop could spend its own
 * default, above the digest's ceiling, so such a run is refused.
 */
export function digestCeilingUnenforced(config: unknown, pipelineType: string | null | undefined): boolean {
  const digest = parseDigestConfig(config);
  return !!digest && digest.maxCostMicros !== null && isHierarchicalPipeline({ pipelineType }) && process.env.PROVIDER_SPEND_CAP !== "true";
}

/**
 * Store the bounded budget on the run (the spend store, the governance check
 * and the step executor all read it from there) and on the loaded `run`.
 * Returns the refusal when the run must not execute.
 */
export async function bindDigestCeiling(
  run: { id: string; jobBudget: Prisma.JsonValue | null; pipeline: { config: unknown } }, tenantId: string,
): Promise<DigestRefusal | null> {
  const verdict = digestRunBudget(run.pipeline.config, run.jobBudget);
  if (verdict.kind === "refuse") return { reason: "digest_invalid", error: "Digest settings are invalid; nothing was run." };
  if (verdict.kind === "keep") return null;
  const { count } = await prisma.run.updateMany({
    where: { id: run.id, pipeline: { company: { tenantId } } }, data: { jobBudget: verdict.jobBudget },
  });
  if (count !== 1) return { reason: "digest_ceiling_not_stored", error: "The digest cost limit could not be set; nothing was run." };
  run.jobBudget = verdict.jobBudget as Prisma.JsonObject;
  return null;
}

/** The runner's check: a loop-driven run is refused when nothing would hold it to the ceiling. */
export async function admitDigestRun(
  run: Parameters<typeof bindDigestCeiling>[0] & { pipeline: { pipelineType?: string | null } }, tenantId: string,
): Promise<DigestRefusal | null> {
  if (digestCeilingUnenforced(run.pipeline.config, run.pipeline.pipelineType)) {
    return { reason: "digest_ceiling_unenforced", error: "A digest with a cost limit cannot run with a manager agent while the provider spend cap is off; nothing was run." };
  }
  return bindDigestCeiling(run, tenantId);
}
