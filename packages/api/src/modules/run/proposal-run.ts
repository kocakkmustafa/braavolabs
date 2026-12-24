import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { proposalPrefix } from "./anchor-run";
import { teamOf, permittedScope } from "./computer-scope";

// BRA-455 BIL-02: a `pca_` run holds the one action an agent asked for on its owner's
// computer (computer-proposal.ts). The marker below is written by the server only, and no
// client chooses a run id, so a run is a proposal exactly when its id says so.
type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(200);
const side = z.number().int().nonnegative();
const seenFacts = z.strictObject({ outcome: z.enum(["picture", "opened", "declined", "not_shown", "no_picture"]),
  width: side, height: side, pointsWidth: side, pointsHeight: side });
export type Seen = z.infer<typeof seenFacts>;
export const proposalMarkerSchema = z.strictObject({
  v: z.literal(1),
  parentRunId: id,
  parentStepId: id,
  parentAttemptMs: z.number().int().positive(),
  // The one computer that may claim it. null: the owner had none enrolled yet, so the
  // first one the owner enrolls and starts it on takes it (a claim binds it for good).
  computerId: z.string().uuid().nullable(),
  // Only this window (its exact title); null: any window of the app.
  window: z.string().min(1).max(500).nullable(),
  // docs/computer-look.md: a look or an app to open, no action. Absent: an action.
  sight: z.enum(["picture", "open"]).optional(),
  // What the computer answered to it.
  seen: seenFacts.optional(),
});
export type ProposalMarker = z.infer<typeof proposalMarkerSchema>;
export const isProposal = (runId: string) => runId.startsWith(proposalPrefix);
export const markerOf = (input: unknown): ProposalMarker | null => {
  const parsed = proposalMarkerSchema.safeParse((input as { computerAction?: unknown } | null)?.computerAction);
  return parsed.success ? parsed.data : null;
};

/**
 * The marker of a proposal that may still happen: the switches are on, its own time is not
 * over, the step that asked is still that attempt of a running run, and its owner still
 * allows this app, window and computer. "other" for every run that is no proposal, null for
 * one that is over.
 */
export async function liveProposal(tx: Tx, actor: { tenantId: string; userId: string }, runId: string):
Promise<ProposalMarker | "other" | null> {
  const state = await proposalState(tx, actor, runId);
  return state === "changed" ? null : state;
}

/** The same, and "changed" when only this ended it: the step is no longer the one its owner allowed. */
export async function proposalState(tx: Tx, actor: { tenantId: string; userId: string }, runId: string):
Promise<ProposalMarker | "other" | "changed" | null> {
  if (!isProposal(runId)) return "other";
  // Without grants a click would be handed out with only the yes to its picture.
  if (process.env.COMPUTER_ACTIONS !== "true" || process.env.EXECUTION_GRANTS !== "true") return null;
  const [row] = await tx.$queryRaw<{ input: unknown; steps: unknown; config: unknown; companyId: string; stepIndex: number; name: string;
    app: string | null }[]>`
    SELECT r.input, l.steps, l.config, l.company_id AS "companyId", s.step_index AS "stepIndex", s.name,
      (SELECT c.input->>'app' FROM run_steps c WHERE c.run_id = r.id ORDER BY c.step_index DESC LIMIT 1) AS app
    FROM runs r
    JOIN pipelines l ON l.id = r.pipeline_id
    JOIN runs p ON p.id = r.input#>>'{computerAction,parentRunId}' AND p.tenant_id = r.tenant_id
      AND p.owner_user_id = r.owner_user_id AND p.pipeline_id = r.pipeline_id AND p.workspace_id = r.workspace_id
    JOIN run_steps s ON s.id = r.input#>>'{computerAction,parentStepId}' AND s.run_id = p.id
    WHERE r.id = ${runId} AND r.tenant_id = ${actor.tenantId} AND r.owner_user_id = ${actor.userId}
      AND r.status = 'RUNNING' AND r.completed_at IS NULL AND r.deadline AT TIME ZONE 'UTC' > clock_timestamp()
      AND p.status = 'RUNNING' AND p.completed_at IS NULL AND (p.state IS NULL OR p.state IN ('RUNNING','RESUMING'))
      AND (p.deadline IS NULL OR p.deadline AT TIME ZONE 'UTC' > clock_timestamp())
      AND s.status = 'RUNNING' AND s.completed_at IS NULL
      AND (extract(epoch FROM s.started_at)*1000)::bigint::text = r.input#>>'{computerAction,parentAttemptMs}'`;
  const marker = row ? markerOf(row.input) : null;
  if (!row || !marker) return null;
  // A scope taken back or narrowed ends what waits under it.
  const found = permittedScope(row, await teamOf(tx, actor.tenantId, row.companyId), actor.userId, row.stepIndex, row.name);
  if (found?.changed) return "changed";
  const scope = found?.scope;
  return scope && (!marker.sight || scope.look) && row.app !== null && scope.apps.includes(row.app) &&
    (scope.window === undefined || scope.window === marker.window) &&
    (scope.computerId === undefined || scope.computerId === marker.computerId) ? marker : null;
}
