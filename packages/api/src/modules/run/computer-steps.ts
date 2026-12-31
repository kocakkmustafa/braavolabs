import type { Prisma } from "@prisma/client";
import { proposalPrefix } from "./anchor-run";
import { scoped } from "./execution-assignment";
import { abandonedResultHash } from "./executor-contract";
import { lookKind } from "./look-input";
import { answers, type AnswerStatus } from "./proposal-end";
import { markerOf } from "./proposal-run";

// BIL-08: what the steps of a run asked for on a computer, for the page of that run (docs/computer-look.md, "On the page of a
// run"). Each action or look is a `pca_` run of its own; this reads them back as short lines. A line has the kind, the app, the
// length of a text and how it ended. The text, the keys, the point, the window, the computer and a picture are never in it.

const kinds = ["click", "type", "key", "scroll", "look", "open"] as const;
export type ComputerStepLine = {
  id: string;
  /** The step of the run that asked. */
  step: string;
  kind: (typeof kinds)[number];
  app: string;
  /** Only for a text: how many characters it has. */
  characters?: number;
  at: string;
  endedAt: string | null;
  result: ComputerStepResult;
};
export type ComputerStepResult = "waiting" | "done" | "sent" | "failed" | "declined" | "expired" | "not_started" | "stopped" | "unknown" |
  "looked" | "opened" | "not_shown" | "no_picture";

/** The words of `answers` a reader needs. Every other end of an action means that it was over before anything was done. */
const results: Partial<Record<AnswerStatus, ComputerStepResult>> = { done: "done", sent: "sent", failed: "failed", declined: "declined",
  look_declined: "declined", open_declined: "declined", expired: "expired", not_started: "not_started", unknown: "unknown",
  looked: "looked", opened: "opened", not_shown: "not_shown", no_picture: "no_picture" };
const saidBy = new Map(Object.entries(answers).map(([status, text]) => [text as string, results[status as AnswerStatus] ?? "stopped"]));

const select = { id: true, input: true, status: true, createdAt: true, completedAt: true, deadline: true,
  steps: { orderBy: { stepIndex: "desc" }, take: 1, select: { name: true, input: true, reasoning: true } } } satisfies Prisma.RunSelect;
type Row = Prisma.RunGetPayload<{ select: typeof select }>;

function lineOf(row: Row, now: Date): ComputerStepLine | null {
  const step = row.steps[0];
  const marker = markerOf(row.input);
  const { kind: input, app, op, value } = (step?.input ?? {}) as { kind?: unknown; app?: unknown; op?: unknown; value?: unknown };
  const kind = kinds.find(k => k === (marker?.sight === "picture" ? "look" : marker?.sight ?? (input === lookKind ? "click" : op)));
  if (!step || !marker || !kind || typeof app !== "string") return null;
  const open = !row.completedAt && row.deadline !== null && row.deadline > now;
  return { id: row.id, step: step.name, kind, app, ...(kind === "type" && typeof value === "string" ? { characters: [...value].length } : {}),
    at: row.createdAt.toISOString(), endedAt: row.completedAt?.toISOString() ?? null,
    // The step says how it ended. Without its words (its process went away, or a later release says it otherwise) only what never came as far as an input is known to have done nothing.
    result: open ? "waiting" : saidBy.get(step.reasoning) ?? (input === "computer.effect" || row.status === "COMPLETED" ? "unknown" : "stopped") };
}

export const maxLines = 200;

/** For GET /runs/:id, after its access check: nothing for a run that asked for nothing, and nothing while the switch is off. */
export async function computerSteps(tenantId: string, run: { id: string; pipelineId: string }):
Promise<{ computerSteps?: { steps: ComputerStepLine[]; /** Older ones are left out. */ cut?: true } }> {
  if (process.env.COMPUTER_ACTIONS !== "true") return {};
  return scoped(tenantId, async tx => {
    const rows = await tx.run.findMany({ where: { id: { startsWith: proposalPrefix }, tenantId, pipelineId: run.pipelineId,
      input: { path: ["computerAction", "parentRunId"], equals: run.id } }, select, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: maxLines + 1 });
    const now = new Date();
    const steps = rows.slice(0, maxLines).reverse().flatMap(row => lineOf(row, now) ?? []);
    if (!steps.length) return {};
    // A computer can still report after the wait for it was over: what it settled then counts, whatever was said before. Only a settled effect has a result hash.
    const open = steps.filter(s => ["unknown", "stopped", "not_started", "expired"].includes(s.result));
    const settled = open.length ? await tx.executionEffect.findMany({ where: { tenantId, resultHash: { not: abandonedResultHash },
      assignment: { tenantId, runId: { in: open.map(s => s.id) } } }, select: { outcome: true, assignment: { select: { runId: true } } } }) : [];
    for (const s of open) {
      const of = settled.filter(e => e.assignment.runId === s.id);
      // Whether the app took it was not looked at any more: sent, not done.
      if (of.length) s.result = of.some(e => e.outcome === "succeeded") ? "sent" : "failed";
    }
    return { computerSteps: { steps, ...(rows.length > maxLines ? { cut: true as const } : {}) } };
  });
}
