import { z } from "zod";
import { nonExecutableRun } from "../run/anchor-run";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { createRedisRegistryStore, type RegistryRedis } from "../relay/registry-store";
import { canonicalAction, computeActionHash } from "../approval/exact-action";
import { computerAction, superviseComputerStep, type Ticket } from "./computer-step";

type Supervisor = Parameters<typeof superviseComputerStep>[1];
const channel = z.strictObject({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  relaySessionId: z.string().min(1),
  assignmentId: z.string().uuid(),
  computerId: z.string().uuid(),
  connectionId: z.string().uuid(),
  computerSessionId: z.string().min(1),
  bundleId: z.string().min(1),
  windowId: z.number().int().positive(),
  sessionId: z.string().uuid(),
  runId: z.string().min(1),
  stepId: z.string().min(1),
  attemptMs: z.number().int().positive(),
});
type Channel = Readonly<z.infer<typeof channel>>;
const enabled = () =>
  [
    "WORK_SESSIONS",
    "RUN_EXECUTION_HOST",
    "COMPUTER_ASSIGNMENTS",
    "EXACT_ACTION_APPROVAL",
    "PAIRING_PASSWORD_SESSIONS",
    "PAIRED_APPROVAL_OUTBOX",
    "PAIRED_PHONE_DECISIONS",
  ].every((k) => process.env[k] === "true");

// Internal only. Neither the relay nor the agent can supply this interface.
// The driver must independently authenticate the full channel and verify
// native confirmation bound to the ticket, live frame and connection.
// No production driver, public route, device operations or automatic retry.
interface Driver extends Pick<Supervisor, "signal" | "dispatch"> {
  target(): Promise<Channel | null>;
  next: Supervisor["attest"];
  // Wake-up only. Never use the result as evidence of a phone decision.
  wait(ticket: Ticket, signal: AbortSignal): Promise<void>;
  verifyLocal(
    ticket: Ticket,
    target: Channel,
    signal: AbortSignal,
  ): Promise<{
    approvalId: string;
    actionHash: string;
    connectionId: string;
    confirmed: true;
  } | null>;
}

async function live(target: Channel, driver: Driver) {
  const { tenantId, userId, relaySessionId } = target;
  if (!enabled() || currentTenantId() !== tenantId || driver.signal.aborted) return false;
  const check = channel.safeParse(await driver.target());
  if (!check.success || !Object.keys(channel.shape).every((k) => check.data[k as keyof Channel] === target[k as keyof Channel]))
    return false;
  const { redis } = await import("../../lib/redis");
  const { relayHostEnd } = await import("../relay/bus");
  const host = await createRedisRegistryStore(redis as unknown as RegistryRedis).load(tenantId, relaySessionId);
  return (
    host?.status === "active" &&
    host.surface === "desktop" &&
    host.userId === userId &&
    host.tenantId === tenantId &&
    host.sessionId === relaySessionId &&
    (await redis.get(relayHostEnd(tenantId, relaySessionId))) === null
  );
}

// Use a dedicated committing pairing executor, never a surrounding transaction.
// An ambiguous commit loses this turn. Only a positive commit can reach dispatch.
async function consume(transaction: AuthorityTransaction, ticket: Ticket, target: Channel, signal: AbortSignal) {
  const { tenantId, userId, computerId, connectionId } = target;
  const action = computerAction(tenantId, ticket.original.runId, ticket.step);
  if (computeActionHash(action) !== ticket.original.actionHash || signal.aborted) return 0;
  return transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ deadline: Date | null }[]>`
      SELECT public.consume_computer_click(${tenantId},${userId},${ticket.approvalId},
        ${canonicalAction(action)},${computerId}::uuid,${connectionId}::uuid) AS deadline`;
    if (signal.aborted) throw new Error("Stopped computer turn");
    return row?.deadline?.getTime() ?? 0;
  });
}

export async function superviseComputerLoop(transaction: AuthorityTransaction, driver: Driver, limit: number) {
  let applied = 0;
  const denied = () => ({ applied, outcome: "denied" as const });
  const { signal } = driver;
  if (!Number.isInteger(limit) || limit < 1 || limit > 8 || !enabled() || signal.aborted) return denied();
  const parsed = channel.safeParse(await driver.target());
  if (!parsed.success) return denied();
  const target = Object.freeze(parsed.data);
  let revision = 0;
  let earliest = 0;
  while (applied < limit) {
    if (!(await live(target, driver)) || signal.aborted) return denied();
    let horizon = 0;
    const outcome = await superviseComputerStep(transaction, {
      signal,
      async attest(tx) {
        const proposal = await driver.next(tx);
        if (!proposal || signal.aborted) return null;
        const original = Object.freeze({ ...proposal.original });
        const preview = computerAction(original.tenantId, original.runId, proposal.preview).input as Ticket["step"];
        if (
          nonExecutableRun(original.runId) ||
          original.tenantId !== target.tenantId ||
          original.recipientUserId !== target.userId ||
          original.relaySessionId !== target.relaySessionId ||
          preview.computerSessionId !== target.computerSessionId ||
          preview.localTaskId !== target.assignmentId ||
          preview.bundleId !== target.bundleId ||
          preview.windowId !== target.windowId ||
          !preview.assignment ||
          preview.assignment.computerId !== target.computerId ||
          preview.assignment.connectionId !== target.connectionId ||
          preview.assignment.runId !== target.runId ||
          preview.assignment.sessionId !== target.sessionId ||
          preview.assignment.stepId !== target.stepId ||
          preview.assignment.attemptMs !== target.attemptMs ||
          preview.revision <= revision ||
          preview.capturedAtMs < earliest
        )
          return null;
        revision = preview.revision;
        return { original, preview };
      },
      async spend(ticket, active) {
        await driver.wait(ticket, active);
        if (active.aborted || !(await live(target, driver)) || active.aborted) return false;
        const proof = await driver.verifyLocal(ticket, target, active);
        if (
          proof?.confirmed !== true ||
          proof.approvalId !== ticket.approvalId ||
          proof.actionHash !== ticket.original.actionHash ||
          proof.connectionId !== target.connectionId ||
          active.aborted ||
          !(await live(target, driver)) ||
          active.aborted
        )
          return false;
        // Last asynchronous operation before handoff. All host lookups precede
        // the assignment lock. A stopped channel must also abort driver.signal.
        horizon = await consume(transaction, ticket, target, active);
        return horizon > Date.now();
      },
      async dispatch(ticket, active) {
        const remaining = horizon - Date.now();
        if (!enabled() || active.aborted || !(remaining > 0 && remaining <= 60000)) throw new Error("Lost computer target");
        const delivery = AbortSignal.any([active, AbortSignal.timeout(remaining)]);
        const receipt = await driver.dispatch(ticket, delivery);
        if (delivery.aborted || Date.now() >= horizon) throw new Error("Unconfirmed computer turn");
        return receipt;
      },
    });
    if (outcome !== "applied") return { applied, outcome };
    applied++;
    earliest = Date.now();
  }
  return { applied, outcome: "limit" as const };
}
