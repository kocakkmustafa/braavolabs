// KOD-10 / KOD-11 / MAL-01: what the holds of calls without a run (spend_session_holds:
// client sessions, and the server's own research, compare and chat calls) add to a tenant's or company's month, and how a usage report of the
// same call takes a hold's place. Reserving and closing: session-hold-store.ts,
// session-call-hold.ts.
//
// One call counts once. A usage report is the durable record of a call, so it
// wins: an open hold is released in the transaction that stores the report. A
// hold that was already closed with an amount (by the client or the sweep)
// cannot change any more, so that amount is taken off again by one activity row.
import type { Prisma, SpendSessionHold } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export const HOLD_RESOURCE = "spend-session-hold";
export const HOLD_ACTION = {
  reserve: "session.hold.reserve", settle: "session.hold.settle", cancel: "session.hold.cancel", worstCase: "session.hold.settled-worst-case",
  reported: "session.hold.reported", superseded: "session.hold.superseded", overrun: "budget.session.overrun",
} as const;
/** The client chooses the call id, so it is never written bare: some timelines read by resourceId alone. */
export const holdResourceId = (callId: string) => `${HOLD_RESOURCE}:${callId}`;

const PAGE = 10_000;

/** Amounts of closed holds that a later report replaced, for holds closed since `start`. */
async function superseded(tx: Tx, tenantId: string, companyId: string, start: Date) {
  let tenant = 0n;
  let company = 0n;
  for (let cursor: string | undefined; ;) {
    // Written after the hold closed, with the same database clock: a hold closed in the period has its row in the period.
    const rows: { id: string; details: unknown }[] = await tx.activityLog.findMany({
      where: { tenantId, action: HOLD_ACTION.superseded, resource: HOLD_RESOURCE, createdAt: { gte: start } },
      select: { id: true, details: true }, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const { details } of rows) {
      const d = details as { actualMicros?: unknown; closedAt?: unknown; companyId?: unknown } | null;
      if (!d || typeof d.actualMicros !== "string" || !/^[0-9]{1,18}$/.test(d.actualMicros) || typeof d.closedAt !== "string" ||
          !Number.isFinite(Date.parse(d.closedAt))) throw new Error("Invalid session hold row");
      if (Date.parse(d.closedAt) < start.getTime()) continue;
      tenant += BigInt(d.actualMicros);
      if (d.companyId === companyId) company += BigInt(d.actualMicros);
    }
    if (rows.length < PAGE) return { tenant, company };
    cursor = rows[rows.length - 1].id;
  }
}

/** Open holds at their worst case plus what was settled since `start`, for the tenant and one company. */
export async function sessionExposure(tx: Tx, tenantId: string, companyId: string, start: Date): Promise<{ tenant: bigint; company: bigint }> {
  const sum = async (scope: { companyId?: string }) => {
    const open = await tx.spendSessionHold.aggregate({ where: { tenantId, ...scope, state: "open" }, _sum: { maximum: true } });
    const settled = await tx.spendSessionHold.aggregate({
      where: { tenantId, ...scope, state: "settled", closedAt: { gte: start } }, _sum: { actual: true } });
    return { open: open._sum.maximum ?? 0n, settled: settled._sum.actual ?? 0n };
  };
  const all = await sum({});
  if (all.open === 0n && all.settled === 0n) return { tenant: 0n, company: 0n };
  // No company named (a session without one): nothing to add up for a company.
  const own = companyId ? await sum({ companyId }) : { open: 0n, settled: 0n };
  const replaced = all.settled === 0n ? { tenant: 0n, company: 0n } : await superseded(tx, tenantId, companyId, start);
  return { tenant: all.open + all.settled - replaced.tenant, company: own.open + own.settled - replaced.company };
}

/**
 * The hold a new usage report belongs to: null when the call has none,
 * "conflict" when the report does not describe the held call (another person,
 * company, model or route). A hold without a company fits a report of any: the
 * client may learn the company only after the call. Call under the tenant's fence.
 */
export async function holdOfReport(tx: Tx, tenantId: string, userId: string,
    report: { callId: string; route: string; model: string; companyId: string }): Promise<SpendSessionHold | null | "conflict"> {
  const hold = await tx.spendSessionHold.findUnique({ where: { tenantId_callId: { tenantId, callId: report.callId } } });
  if (!hold) return null;
  // Only a client's own hold: a report never takes the place of a call the server made.
  return hold.sessionKind === "code" && hold.userId === userId && (hold.companyId === null || hold.companyId === report.companyId) && hold.model === report.model && report.route === "tenant-key"
    ? hold : "conflict";
}

/** The report is stored: from now on it carries the call's cost, the hold nothing. Same transaction as the report. */
export async function replaceHoldByReport(tx: Tx, hold: SpendSessionHold, at: Date): Promise<void> {
  const { tenantId, callId, companyId } = hold;
  const row = { tenantId, actor: hold.userId!, resource: HOLD_RESOURCE, resourceId: holdResourceId(callId), createdAt: at };
  if (hold.state === "open") {
    await tx.spendSessionHold.update({ where: { tenantId_callId: { tenantId, callId }, state: "open" }, data: { state: "cancelled", closedAt: at } });
    await tx.activityLog.create({ data: { ...row, action: HOLD_ACTION.reported, details: { companyId, maximumMicros: hold.maximum.toString() } } });
  } else if (hold.state === "settled") {
    await tx.activityLog.create({ data: { ...row, action: HOLD_ACTION.superseded,
      details: { companyId, actualMicros: hold.actual!.toString(), closedAt: hold.closedAt!.toISOString() } } });
  }
}
