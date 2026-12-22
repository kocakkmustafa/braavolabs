// SOH-09 b: the digest's own ceiling on every run of a digest pipeline, whatever
// started it (manual, webhook, retry, step rerun). Applied where execution
// starts, not where a run is created, so no entry point can miss it.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { parseJobBudget } from "../run/job-budget";
import { microsToUsd, parseDigestConfig } from "./digest-limit";

export type DigestRunBudget =
  | { kind: "keep" }
  | { kind: "bound"; jobBudget: Prisma.InputJsonObject }
  /** Malformed marker: a digest never runs unbounded. */
  | { kind: "refuse" };

/** What the ceiling does to a run's job budget. Only ever narrows `maxUsd`. Pure. */
export function digestRunBudget(config: unknown, jobBudget: unknown): DigestRunBudget {
  const digest = parseDigestConfig(config);
  if (digest === null) return { kind: "keep" };
  if (digest === false) return { kind: "refuse" };
  if (digest.maxCostMicros === null) return { kind: "keep" };
  const parsed = parseJobBudget(jobBudget);
  // A malformed job budget already stops the run at its first governance check.
  if (!parsed.ok) return { kind: "keep" };
  const ceiling = microsToUsd(digest.maxCostMicros);
  if (parsed.budget?.maxUsd !== undefined && parsed.budget.maxUsd <= ceiling) return { kind: "keep" };
  return { kind: "bound", jobBudget: { ...parsed.budget, maxUsd: ceiling } };
}

/**
 * Store the bounded budget on the run (the spend store, the governance check
 * and the step executor all read it from there) and on the loaded `run`.
 * Returns false when the run must not execute.
 */
export async function bindDigestCeiling(
  run: { id: string; jobBudget: Prisma.JsonValue | null; pipeline: { config: unknown } }, tenantId: string,
): Promise<boolean> {
  const verdict = digestRunBudget(run.pipeline.config, run.jobBudget);
  if (verdict.kind === "refuse") return false;
  if (verdict.kind === "keep") return true;
  const { count } = await prisma.run.updateMany({
    where: { id: run.id, pipeline: { company: { tenantId } } }, data: { jobBudget: verdict.jobBudget },
  });
  if (count !== 1) return false;
  run.jobBudget = verdict.jobBudget as Prisma.JsonObject;
  return true;
}
