/**
 * MAL-05: a spend limit of the customer does not cover the next model call, and the customer's own chain has a model on their
 * own machine: the run goes on with that one. Behind SPEND_CAP_LOCAL_FALLBACK (OFF). Rules: spend-policy.md, "Local model at a limit".
 * The switch itself is in agent/claude.ts; which link counts as local, in services/provider-chain.ts (runsOnOwnMachine).
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import type { SpendLimit } from "../../lib/provider-reservation";

export const localFallbackOn = (): boolean =>
  process.env.SPEND_CAP_LOCAL_FALLBACK === "true" && process.env.PROVIDER_SPEND_CAP === "true";

/** Every change of the provider inside a run has this action; `details.cause` tells this one apart. */
export const PROVIDER_CHANGED = "run.provider_failover";
export const LIMIT_CAUSE = "spend_limit";
/** The local model could not go on either: the run ends with the refusal of the limit. */
export const LOCAL_FAILED = "run.local_fallback_failed";

type Step = Readonly<{ tenantId: string; runId: string; runStepId: string }>;

const LIMIT_NAMES: Readonly<Record<SpendLimit, string>> = {
  tenant: "account", company: "company", project: "project", agent: "agent", run: "run", job: "job", step: "step",
};
const nameOf = (limit: unknown): string =>
  typeof limit === "string" && Object.hasOwn(LIMIT_NAMES, limit) ? `${LIMIT_NAMES[limit as SpendLimit]} spend limit` : "spend limit";

/** What the person reads on the step, oldest first, each sentence once and where it was last true. Only names, never an amount or the text of a provider. */
function localFallbackSentences(rows: readonly { action: string; details: unknown }[]): string[] {
  const said = rows.map(({ action, details }) => {
    const { limit, to, provider, model } = (details ?? {}) as Record<string, unknown>;
    return action === LOCAL_FAILED ? `The local model ${String(model)} (${String(provider)}) could not go on.`
      : `The ${nameOf(limit)} did not cover the next call, so this step went on with the local model ${String(model)} (${String(to)}).`;
  });
  return said.filter((sentence, i) => said.lastIndexOf(sentence) === i);
}

/** The sentences for every leg of the step; none when there was no switch. Never throws. */
async function sentencesOf({ tenantId, runId, runStepId }: Step): Promise<string[]> {
  if (!localFallbackOn()) return [];
  try {
    const newest = await runWithTenant(tenantId, async () => await prisma.activityLog.findMany({
      where: { tenantId, resource: "run", resourceId: runId, action: { in: [PROVIDER_CHANGED, LOCAL_FAILED] },
        AND: [{ details: { path: ["runStepId"], equals: runStepId } }, { details: { path: ["cause"], equals: LIMIT_CAUSE } }] },
      // Within one millisecond a failure comes before the switch it leads to, never after: a request lies in between.
      select: { action: true, details: true }, orderBy: [{ createdAt: "desc" }, { action: "desc" }], take: 50,
    }));
    return localFallbackSentences(newest.reverse());
  } catch (err) {
    logger.warn({ runId, runStepId, err }, "local model at a limit: the step cannot say it, the activity of the run does");
    return [];
  }
}

export const localFallbackNote = async (step: Step): Promise<string> => (await sentencesOf(step)).join(" ");

/** A new note for a delegation that stops or goes on: it replaces the old one, so what the person has to know of the switch is put behind it. */
export const withLocalFallbackNote = async (step: Step, note: string): Promise<string> => [note, ...await sentencesOf(step)].join(" ");

/**
 * A manager or a delegation keeps the note it began with, so the sentences are put behind it, anew after each switch and each
 * failure: what an earlier one or an earlier leg put there is taken out first. A plain step says it when it ends (executor.ts).
 */
export async function tellDelegatedStep(step: Step & { claimStartedAt?: Date }): Promise<void> {
  const sentences = await sentencesOf(step);
  if (!sentences.length) return;
  const { tenantId, runId, runStepId: id, claimStartedAt } = step;
  const where = { id, runId, status: "RUNNING" as const, startedAt: claimStartedAt, run: { pipeline: { company: { tenantId } } } };
  try {
    await runWithTenant(tenantId, async () => {
      const row = await prisma.runStep.findFirst({ where, select: { reasoning: true } });
      if (!row) return;
      const before = sentences.reduce((note, sentence) => note.replaceAll(sentence, ""), row.reasoning ?? "").trim();
      await prisma.runStep.updateMany({ where, data: { reasoning: [before, ...sentences].filter(Boolean).join(" ") } });
    });
  } catch (err) {
    logger.warn({ runId, runStepId: id, err }, "local model at a limit: the delegated step cannot say it, the activity of the run does");
  }
}
