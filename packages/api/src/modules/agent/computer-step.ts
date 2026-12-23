import { z } from "zod";
import { issuePairedGrant, type TaskAttestation } from "../../lib/paired-outbox";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { computeActionHash, type ExactAction } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";

import { scopeSchema } from "../device-pairing/contract";

const id = scopeSchema.shape.sessionId;
const integer = z.number().int().safe().positive();
const click = z
  .strictObject({
    op: z.literal("click"),
    relaySessionId: id,
    localTaskId: id,
    localActionId: id,
    computerSessionId: id,
    bundleId: z.string().regex(/^[A-Za-z0-9_.-]{1,255}$/),
    windowId: integer.max(0xffffffff),
    // Read together with the picture. Optional only for reviews older than it: click-request.ts always sends it.
    windowTitle: z.string().max(500).refine((title) => !/\p{Surrogate}/u.test(title)).optional(),
    // BIL-07: the app is not brought to the front. Absent = it is.
    background: z.literal(true).optional(),
    revision: integer,
    assignment: z.strictObject({
      computerId: z.string().uuid(), connectionId: z.string().uuid(), sessionId: z.string().uuid(),
      runId: id, stepId: id, attemptMs: integer, revision: integer,
    }).optional(),
    pngSha256: z.string().regex(/^[a-f0-9]{64}$/),
    pointsWidth: integer.max(65536),
    pointsHeight: integer.max(65536),
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
    capturedAtMs: integer,
    expiresAtMs: integer,
  })
  .refine((p) => p.x < p.pointsWidth && p.y < p.pointsHeight && p.expiresAtMs > p.capturedAtMs && p.expiresAtMs - p.capturedAtMs <= 60_000);

type Original = NonNullable<Awaited<ReturnType<TaskAttestation>>>["original"];
type Step = Readonly<z.infer<typeof click>>;
export type Ticket = Readonly<{ original: Readonly<Original>; step: Step; approvalId: string }>;

export function computerAction(tenantId: string, runId: string, preview: unknown): ExactAction {
  // SPEND is the paired review envelope. No charge or screenshot travels with it.
  return { tenantId, runId, type: "SPEND", toolName: "computer.click.v1", amountUsd: null, input: Object.freeze(click.parse(preview)) };
}

interface Supervisor {
  signal: AbortSignal;
  // Trusted task source under lock, never a relay event or model-supplied identity.
  attest(tx: Parameters<TaskAttestation>[0]): Promise<{ original: Original; preview: unknown } | null>;
  // Must revalidate the live task, host and pair and atomically spend the signed
  // decision under the DB clock. No ordinary grant or relay approval fallback.
  spend(ticket: Ticket, signal: AbortSignal): Promise<boolean>;
  // Host must require native confirmation, re-check Stop, expiry and the fresh
  // window digest at injection, and return a correlated receipt. Never retry.
  dispatch(ticket: Ticket, signal: AbortSignal): Promise<{ approvalId: string; actionHash: string; applied: boolean }>;
}

// One iteration per fresh preview. Intentionally unmounted until the paired
// database role can consume decisions and a trusted host adapter exists.
export async function superviseComputerStep(transaction: AuthorityTransaction, host: Supervisor) {
  const { signal } = host;
  let grantDeadline = 0;
  let pending: Omit<Ticket, "approvalId"> | undefined;
  // Fail the whole insert if the generic paired TTL would outlive this preview.
  const bounded: AuthorityTransaction = (work) =>
    transaction(async (tx) => {
      const result = await work(tx);
      if (typeof result === "string") {
        if (!pending) throw new Error("Missing computer task");
        const row = await tx.pairedApproval.findFirstOrThrow({
          where: { approvalId: result, tenantId: pending.original.tenantId },
        });
        const now = (await grantClockIn(tx)).getTime();
        grantDeadline = row.expiresAt.getTime();
        if (signal.aborted || !(now < grantDeadline && grantDeadline <= pending.step.expiresAtMs))
          throw new Error("Unsafe computer grant lifetime");
      }
      return result;
    });
  const approvalId = await issuePairedGrant(bounded, async (tx) => {
    const task = await host.attest(tx);
    if (!task || signal.aborted) return null;
    const original = Object.freeze({ ...task.original });
    const action = computerAction(original.tenantId, original.runId, task.preview);
    const step = action.input as Step;
    if (step.assignment) Object.freeze(step.assignment);
    const now = (await grantClockIn(tx)).getTime();
    if (
      signal.aborted ||
      original.surface !== "desktop" ||
      original.actionHash !== computeActionHash(action) ||
      original.localActionId !== step.localActionId ||
      original.localTaskId !== step.localTaskId ||
      original.relaySessionId !== step.relaySessionId ||
      !(step.capturedAtMs <= now && now < step.expiresAtMs)
    )
      return null;
    pending = { original, step };
    return { original, action, description: "Supervised computer click" };
  });
  if (!approvalId || !pending) return "denied";
  const ticket = Object.freeze({ ...pending, approvalId });
  const { capturedAtMs } = ticket.step;
  const expiresAtMs = Math.min(ticket.step.expiresAtMs, grantDeadline);
  const deadline = AbortSignal.timeout(Math.min(60_000, Math.max(0, expiresAtMs - Date.now())));
  const active = AbortSignal.any([signal, deadline]);
  const current = () => {
    const now = Date.now();
    return !active.aborted && capturedAtMs <= now && now < expiresAtMs;
  };
  // Revoke even if a waiting phone or host ignores cancellation.
  let cleanup: Promise<void> | undefined;
  const revoke = () => {
    cleanup ??= transaction(async (tx) => {
      await tx.pairedApproval.updateMany({
        where: { approvalId, tenantId: ticket.original.tenantId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
    void cleanup.catch(() => {}); // observed again in finally
  };
  active.addEventListener("abort", revoke, { once: true });
  try {
    if (!current() || (await host.spend(ticket, active)) !== true || !current()) return "denied";
    try {
      const receipt = await host.dispatch(ticket, active);
      if (current() && receipt.applied === true && receipt.approvalId === approvalId && receipt.actionHash === ticket.original.actionHash)
        return "applied";
    } catch {
      /* A lost reply may mean the click took effect. */
    }
    return "unconfirmed";
  } finally {
    active.removeEventListener("abort", revoke);
    revoke();
    await cleanup;
  }
}
