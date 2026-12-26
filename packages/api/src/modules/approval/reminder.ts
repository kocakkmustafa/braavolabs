/**
 * OTO-02, switch APPROVALS_WAIT: one quiet push a day about the cards that still wait for a person who may decide them. Part of the
 * hourly look (expiry-cron.ts), which runs in every API process, so the day is claimed in the database (`reminded_on`) before
 * anything is sent: a lost answer costs one reminder, it never makes a second one.
 *
 * Only between nine and six on the person's own clock. No time zone = nothing is sent. The text names a number, never a card's words.
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { memberCompany } from "../../lib/company-scope";
import { roleCan } from "../../lib/rbac";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { grantClock } from "./grant-clock";
import { computerOwner, COMPUTER_QUESTION, isPermissionQuestion, permissionAsker, PERMISSION_QUESTION } from "./open-gate";

const PAGE = 200;
const FROM_HOUR = 9;
const TO_HOUR = 18;
/** A card younger than this was announced a moment ago. */
export const REMIND_AFTER_MS = 8 * 60 * 60_000;

/** An IANA name this server knows; an offset like "+03:00" is none. */
export function knownTimeZone(zone: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(zone)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

/** The calendar day (as the date column stores it) and the hour on the clock of `zone`. Throws for a zone nobody knows. */
export function localDay(now: Date, zone: string): { day: Date; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric",
  }).formatToParts(now);
  const of = (type: string) => Number(parts.find(p => p.type === type)!.value);
  return { day: new Date(Date.UTC(of("year"), of("month") - 1, of("day"))), hour: of("hour") };
}

/** Call it system-scoped. A person whose reminder fails stops nobody else. */
export async function remindOfWaiting(opts: { now?: Date; tenantIds?: string[] } = {}): Promise<{ sent: number; failed: number }> {
  const now = opts.now ?? await grantClock();
  const done = { sent: 0, failed: 0 };
  let after = "";
  for (;;) {
    const page = await prisma.notificationPref.findMany({
      where: { id: { gt: after }, approvals: true, approvalReminders: true, timeZone: { not: null }, ...(opts.tenantIds ? { user: { tenantId: { in: opts.tenantIds } } } : {}) },
      select: { id: true, userId: true, timeZone: true, remindedOn: true, user: { select: { tenantId: true, role: true } } },
      orderBy: { id: "asc" }, take: PAGE,
    });
    for (const pref of page) {
      try {
        if (!roleCan(pref.user.role, "approval:decide")) continue;
        const { day, hour } = localDay(now, pref.timeZone!);
        if (hour < FROM_HOUR || hour >= TO_HOUR || (pref.remindedOn && pref.remindedOn >= day)) continue;
        if (await runWithTenant(pref.user.tenantId, () => remind(pref, day, now))) done.sent += 1;
      } catch (err) {
        done.failed += 1;
        logger.error({ userId: pref.userId, err }, "Reminding of waiting approvals failed");
      }
    }
    if (page.length < PAGE) return done;
    after = page[page.length - 1]!.id;
  }
}

async function remind(pref: { id: string; userId: string; timeZone: string | null; user: { tenantId: string } }, day: Date, now: Date): Promise<boolean> {
  const { userId, user: { tenantId } } = pref;
  // A site question and a question about somebody's computer are one person's matter: nobody else is reminded of them.
  const theirs = (await prisma.approval.findMany({ where: { status: "PENDING", openEnded: true, type: "INPUT",
    OR: [{ metadata: { path: [PERMISSION_QUESTION, "authority", "tenantId"], equals: tenantId } }, { metadata: { path: [COMPUTER_QUESTION, "tenantId"], equals: tenantId } }],
    run: { pipeline: { company: memberCompany({ tenantId, userId }) } } }, select: { id: true, type: true, metadata: true } }))
    .filter(row => (isPermissionQuestion(row) ? permissionAsker(row) : computerOwner(row)) !== userId).map(row => row.id);
  const where = {
    ...(theirs.length ? { id: { notIn: theirs } } : {}),
    status: "PENDING" as const, openEnded: true, createdAt: { lte: new Date(now.getTime() - REMIND_AFTER_MS) },
    run: { pipeline: { company: { ...memberCompany({ tenantId, userId }), status: { not: "ARCHIVED" as const } } } },
  };
  const oldest = () => prisma.approval.findFirst({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true } });
  if (!await oldest()) return false;
  // Asked with what was read: a reminder switched off or a zone changed in between is respected.
  const { count: mine } = await prisma.notificationPref.updateMany({
    where: { id: pref.id, userId, user: { tenantId }, approvals: true, approvalReminders: true, timeZone: pref.timeZone, OR: [{ remindedOn: null }, { remindedOn: { lt: day } }] },
    data: { remindedOn: day },
  });
  if (mine !== 1) return false;
  // Looked at again: what was decided meanwhile is not asked for.
  const card = await oldest();
  const count = card ? await prisma.approval.count({ where }) : 0;
  if (!card || !count) return false;
  await notifyUser(userId, "approval", {
    title: "Approvals are waiting", body: `Waiting for your decision: ${count}`, quiet: true,
    localized: { title: "push.waitingTitle", body: "push.waitingBody", parameters: { count } },
    data: { kind: "approval", id: card.id },
  });
  return true;
}
