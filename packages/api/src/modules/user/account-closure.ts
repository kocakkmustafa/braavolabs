/**
 * Close (and reopen) the account of a person who is under 18: the one way support has.
 * Procedure and who may decide: docs/runbooks/account-closure.md. State and refusals: lib/account-closure.ts.
 *
 * Nothing is deleted. In one transaction, with the tenant row locked like DELETE /users/me locks it:
 *   - a person who runs a workspace with other members hands it over first, or nothing happens (409);
 *   - a person who is alone in the workspace has its active companies paused;
 *   - saved devices, phone and chat links and standing permissions of the person end;
 *   - the ledger row is written. It carries the case reference and never the age.
 * After the commit the sessions and the person's running work end. Every step can be repeated: a second call
 * writes no second row and only finishes what an earlier call could not.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { currentTenantId } from "../../lib/tenant-context";
import { activeClosures, CLOSED_ACTION, REOPENED_ACTION } from "../../lib/account-closure";
import { endSessionsData, signOutEverywhereEnabled } from "../../lib/session-version";
import { AppError } from "../../middleware/error";
import { endQuestions } from "../approval/open-gate";
import { revokeAllRefreshTokens } from "../auth/auth.service";
import { syncAppleSeats } from "../team-seats/apple-seats";
import { cancelRunForScope, STOPPABLE } from "../governance/scope-stop";
import { revokeKnowledgeMember } from "../memory/knowledge-selection-hooks";
import { memberLeft } from "../team-seats/store";
import { endedBy } from "../run/execution-assignment";
import { transferSoleOwnerships } from "./owner-transfer";

type Tx = Prisma.TransactionClient;
export type Subject = { userId: string; tenantId: string };

export interface ClosureCheck {
  alreadyClosed: boolean;
  /** Other members of the workspace whose account is open. */
  otherMembers: number;
  /** True: name a new owner from the workspace, or the closing is refused. */
  handoverRequired: boolean;
  /** What still bills the workspace. Support ends the first; the person ends the second in the store. */
  billing: { stripe: boolean; store: boolean };
}

const RANK = { OWNER: 2, ADMIN: 1, MEMBER: 0 } as const;

/** Every function here runs in the tenant context of the person, never without one. */
function assertContext({ tenantId }: Subject) {
  if (currentTenantId() !== tenantId) throw new Error("account closure needs the tenant context of the person");
}

/** A company of the person that no other open owner or admin could take over (the rule of owner-transfer.ts). */
async function onlyOwnerOfACompany(db: Tx, { userId, tenantId }: Subject, others: { id: string; role: keyof typeof RANK }[]) {
  if (others.some((m) => RANK[m.role] > 0)) return false;
  const open = others.map((m) => m.id);
  return await db.company.count({ where: {
    tenantId, members: { some: { userId, tenantId, role: "OWNER" }, none: { userId: { in: open }, tenantId, role: "OWNER" } },
  } }) > 0;
}

async function standing(db: Tx, { userId, tenantId }: Subject) {
  const [closed, members] = await Promise.all([
    activeClosures(db as never, tenantId),
    db.user.findMany({ where: { tenantId }, select: { id: true, role: true, email: true } }),
  ]);
  const person = members.find((m) => m.id === userId);
  if (!person) throw new AppError(404, "No account with this e-mail");
  const others = members.filter((m) => m.id !== userId && !closed.has(m.id));
  return {
    closureId: closed.get(userId) ?? null,
    person,
    others,
    alone: others.length === 0,
    handoverRequired: others.length > 0 && (await onlyOwnerOfACompany(db, { userId, tenantId }, others)
      || (RANK[person.role] > 0 && !others.some((m) => RANK[m.role] >= RANK[person.role]))),
  };
}

export async function checkClosure(subject: Subject): Promise<ClosureCheck> {
  assertContext(subject);
  const { tenantId } = subject;
  const s = await standing(prisma as unknown as Tx, subject);
  const [tenant, store] = await Promise.all([
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { stripeSubscriptionId: true } }),
    prisma.mobileSubscription.count({ where: { tenantId, status: { in: ["active", "in_grace_period", "paused"] } } }),
  ]);
  return {
    alreadyClosed: s.closureId !== null,
    otherMembers: s.others.length,
    handoverRequired: s.closureId === null && s.handoverRequired,
    billing: { stripe: Boolean(tenant?.stripeSubscriptionId), store: store > 0 },
  };
}

const handover = () => new AppError(409, "This person runs a workspace with other members: hand it over first (newOwnerEmail)", undefined, "HANDOVER_REQUIRED");

async function handOver(tx: Tx, subject: Subject, s: Awaited<ReturnType<typeof standing>>, newOwnerEmail?: string) {
  const { tenantId, userId } = subject;
  // Nobody becomes an owner by a field filled in by mistake.
  if (newOwnerEmail && !s.handoverRequired) throw new AppError(409, "No new owner is needed: leave newOwnerEmail out", undefined, "HANDOVER_NOT_NEEDED");
  const heir = newOwnerEmail ? s.others.find((m) => m.email.toLowerCase() === newOwnerEmail) : undefined;
  if (newOwnerEmail && !heir) throw new AppError(409, "The new owner must be another member of the same workspace with an open account", undefined, "NEW_OWNER_INVALID");
  if (s.handoverRequired && !heir) throw handover();
  if (heir && heir.role !== "OWNER") {
    await tx.user.updateMany({ where: { id: heir.id, tenantId }, data: { role: "OWNER" } });
    await tx.activityLog.create({
      data: {
        tenantId, actor: "system", action: "user.role_update", resource: "user", resourceId: heir.id,
        details: { from: heir.role, to: "OWNER", reason: "ownership_change" },
      },
    });
  }
  // Same rule as a deletion: no company may lose its only owner. Here it blocks instead of leaving an orphan.
  const moved = await transferSoleOwnerships(tx, { tenantId, userId, reason: "ownership_change", to: heir?.id });
  if (moved.orphaned > 0) throw handover();
  await tx.companyMember.updateMany({ where: { tenantId, userId, role: "OWNER" }, data: { role: "MEMBER" } });
  if (s.person.role !== "MEMBER") {
    await tx.user.updateMany({ where: { id: userId, tenantId }, data: { role: "MEMBER" } });
    await tx.activityLog.create({
      data: {
        tenantId, actor: "system", action: "user.role_update", resource: "user", resourceId: userId,
        details: { from: s.person.role, to: "MEMBER", newOwnerId: heir?.id ?? null, reason: "ownership_change" },
      },
    });
  }
}

/** Everything outside a session that could still act for the person. */
async function endAccess(tx: Tx, { tenantId, userId }: Subject) {
  const live = { tenantId, userId, revokedAt: null };
  const now = { revokedAt: new Date() };
  if (signOutEverywhereEnabled()) await tx.user.updateMany({ where: { id: userId, tenantId }, data: {
    // The number of the sessions alone does not count as a change of the person's authority; the closure is one.
    ...endSessionsData(), authorityVersion: { increment: 1 },
  } });
  await tx.pushSession.deleteMany({ where: { tenantId, userId } });
  await tx.device.deleteMany({ where: { userId, user: { tenantId } } });
  // A watch key works only together with the live key of its phone, so it ends with this line.
  await tx.deviceCredential.updateMany({ where: live, data: now });
  await tx.executorCredential.updateMany({ where: live, data: now });
  await tx.executionAssignment.updateMany({ where: { tenantId, userId, ended: false }, data: endedBy("revoked") });
  await tx.telegramLink.updateMany({ where: live, data: now });
  await tx.scopedPermission.updateMany({ where: live, data: now });
}

export interface CloseResult {
  /** False: the account was closed before this call. */
  closed: boolean;
  stoppedRuns: number;
  /** Running work that could not be stopped now. It is refused at its next step; call again to finish. */
  unfinishedRuns: number;
  /**
   * False: a session could not be ended now. The account is refused everywhere all the same; call again to finish.
   * True covers the sessions found by this call: a sign-in in the same moment can store one just after it.
   */
  sessionsEnded: boolean;
}

export async function closeAccount(
  subject: Subject,
  args: { reference: string; adminId: string; newOwnerEmail?: string },
): Promise<CloseResult> {
  assertContext(subject);
  const { tenantId, userId } = subject;
  const done = await tenantTx(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} AND tenant_id = ${tenantId} FOR UPDATE`;
    const s = await standing(tx, subject);
    if (s.closureId) return { id: s.closureId, alone: s.alone, isNew: false };
    if (s.alone) {
      await tx.company.updateMany({ where: { tenantId, status: "ACTIVE" }, data: { status: "PAUSED" } });
    } else {
      await handOver(tx, subject, s, args.newOwnerEmail);
    }
    await endAccess(tx, subject);
    await memberLeft(tx, tenantId, userId);
    const row = await tx.activityLog.create({
      data: {
        tenantId, actor: "system", action: CLOSED_ACTION, resource: "user", resourceId: userId,
        // Who decided, checkable against a known admin id without showing it to the workspace.
        details: { reference: args.reference, decidedBy: createHash("sha256").update(args.adminId).digest("hex") },
      },
      select: { id: true },
    });
    return { id: row.id, alone: s.alone, isNew: true };
  });

  // Ends the short pairing sessions too. The account is refused already, so a failure here does not hold up the rest.
  let sessionsEnded = false;
  try {
    sessionsEnded = await revokeAllRefreshTokens(userId);
    if (!sessionsEnded) logger.error({ closureId: done.id }, "account closure could not end sessions");
  } catch (err) {
    logger.error({ err, closureId: done.id }, "account closure could not end sessions");
  }
  revokeKnowledgeMember({ tenantId, userId });
  const runs = await prisma.run.findMany({
    where: {
      status: { in: [...STOPPABLE] }, pipeline: { company: { tenantId } },
      ...(done.alone ? {} : { ownerUserId: userId }),
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const ended: Parameters<typeof cancelRunForScope>[3] = [];
  let stoppedRuns = 0;
  let unfinishedRuns = 0;
  for (const { id } of runs) {
    try {
      if (await cancelRunForScope({ tenantId, userId: "system" }, id, done.id, ended) === "stopped") stoppedRuns += 1;
    } catch (err) {
      logger.error({ err, runId: id, closureId: done.id }, "account closure could not cancel run");
      unfinishedRuns += 1;
    }
  }
  await endQuestions(tenantId, ended);
  await syncAppleSeats(tenantId);
  logger.info({ closureId: done.id, isNew: done.isNew, stoppedRuns, unfinishedRuns, sessionsEnded }, "account closure");
  return { closed: done.isNew, stoppedRuns, unfinishedRuns, sessionsEnded };
}

/**
 * The way back after a mistake. Sign-in opens again; paused companies and a handed-over role stay as they are.
 * Only when no open account could run the workspace any more does the person become its owner again.
 */
export async function reopenAccount(subject: Subject, args: { reference: string; adminId: string }): Promise<{ reopened: boolean }> {
  assertContext(subject);
  const { tenantId, userId } = subject;
  return tenantTx(async (tx) => {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} AND tenant_id = ${tenantId} FOR UPDATE`;
    const { closureId, person, others } = await standing(tx, subject);
    if (!closureId) return { reopened: false };
    if (person.role === "MEMBER" && !others.some((m) => RANK[m.role] > 0)) {
      await tx.user.updateMany({ where: { id: userId, tenantId }, data: { role: "OWNER" } });
      await tx.activityLog.create({
        data: {
          tenantId, actor: "system", action: "user.role_update", resource: "user", resourceId: userId,
          details: { from: "MEMBER", to: "OWNER", reason: "ownership_change" },
        },
      });
    }
    await tx.activityLog.create({
      data: {
        tenantId, actor: "system", action: REOPENED_ACTION, resource: "user", resourceId: userId,
        details: { releases: [closureId], reference: args.reference, decidedBy: createHash("sha256").update(args.adminId).digest("hex") },
      },
    });
    return { reopened: true };
  });
}
