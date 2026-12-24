/**
 * EKP-08: who may be chosen as a reviewer of a step (`orderedApprovers`), and the check of that choice when a pipeline is
 * saved and when a person starts it. It gives no authority: the runner rechecks every reviewer when the step is reached
 * and at each signature (ordered-review.ts, lockReviewScope); this only says so before work is done and paid for.
 * Switch ORDERED_REVIEW_GATE (docs/ordered-review.md), OFF: nothing is checked or offered here.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { closedUserIds } from "../../lib/account-closure-ledger";
import { prisma } from "../../lib/db";
import { roleCan, type AppRole } from "../../lib/rbac";
import { AppError } from "../../middleware/error";
import { canonicalJson } from "../skills-registry/signing";
import { isOrderedReviewGateEnabled } from "./ordered-review";

type Reader = Pick<Prisma.TransactionClient, "companyMember" | "user" | "activityLog">;
export interface Reviewer { userId: string; name: string }
/** The rules of lockReviewScope: distinct accounts, one to 32. */
const chosenList = z.array(z.string().min(1).max(128)).min(1).max(32).refine(ids => new Set(ids).size === ids.length);

const shownName = (user: { name: string | null; email: string }) => (user.name ? `${user.name} (${user.email})` : user.email);

const refuse = (step: unknown, why: string, code: string): never => {
  const name = String((step as { name?: unknown } | null)?.name ?? "").slice(0, 80);
  throw new AppError(422, `Step "${name}": ${why}`, undefined, code);
};

/** Members of this company who may decide approvals now and have a confirmed address. */
export async function reviewerCandidates(db: Reader, tenantId: string, companyId: string): Promise<Reviewer[]> {
  const closed = new Set(await closedUserIds(db, tenantId));
  const members = await db.companyMember.findMany({
    where: { tenantId, companyId, company: { tenantId }, user: { tenantId, emailVerifiedAt: { not: null } } },
    select: { user: { select: { id: true, name: true, email: true, role: true } } },
    orderBy: { userId: "asc" },
  });
  return members.filter(({ user }) => roleCan(user.role as AppRole, "approval:decide") && !closed.has(user.id))
    .map(({ user }) => ({ userId: user.id, name: shownName(user) }));
}

const configOf = (step: unknown) => {
  const config = step && typeof step === "object" ? (step as { config?: unknown }).config : undefined;
  return config && typeof config === "object" && !Array.isArray(config) && "orderedApprovers" in config
    ? config as { orderedApprovers: unknown } : null;
};
const chosenIn = (steps: unknown) => (Array.isArray(steps) ? steps : []).flatMap(step => {
  const config = configOf(step);
  return config ? [{ step, chosen: config.orderedApprovers }] : [];
});

/**
 * Every named reviewer of these steps could sign now, and none of them is `requester`: the person the run answers for, who
 * never approves their own work (requesterOf). `requester` null: nobody knows yet who will start it. `before`: the saved
 * steps. A list that already stands there is not refused again, so that one lost reviewer does not block every other edit;
 * it counts once for each step that has it, so it cannot be copied to another one. The editor shows them as lost, and neither
 * a start nor the step accepts them.
 */
export async function assertReviewersCanSign(input: { tenantId: string; companyId: string; steps: unknown; requester: string | null; pipelineType?: string; before?: unknown }) {
  if (!isOrderedReviewGateEnabled()) return;
  const kept = chosenIn(input.before).map(({ chosen }) => JSON.stringify(chosen));
  const named = chosenIn(input.steps).filter(({ chosen }) => {
    const at = kept.indexOf(JSON.stringify(chosen));
    if (at >= 0) kept.splice(at, 1);
    return at < 0;
  });
  if (!named.length) return;
  if (input.pipelineType === "HIERARCHICAL") return refuse(named[0]!.step, "reviewers work only in a pipeline that runs its steps in order.", "reviewers_invalid");
  const able = new Set((await reviewerCandidates(prisma as unknown as Reader, input.tenantId, input.companyId)).map(one => one.userId));
  for (const { step, chosen } of named) {
    const list = chosenList.safeParse(chosen);
    if (!list.success) return refuse(step, "name one to 32 different reviewers.", "reviewers_invalid");
    if (list.data.some(id => !able.has(id))) return refuse(step, "a chosen reviewer may not approve in this company any more. Choose the reviewers again.", "reviewer_not_allowed");
    if (input.requester && list.data.includes(input.requester)) return refuse(step, "the person a run answers for cannot review it.", "reviewer_is_requester");
  }
  // The step asks for the confirmed address of the requester too (lockReviewScope).
  if (input.requester && !await prisma.companyMember.findFirst({
    where: { tenantId: input.tenantId, companyId: input.companyId, userId: input.requester, user: { tenantId: input.tenantId, emailVerifiedAt: { not: null } } }, select: { id: true },
  })) refuse(named[0]!.step, "confirm your own e-mail address before you start it.", "reviewer_requester_unconfirmed");
}

/** Whether a change makes a pipeline start by itself that did not before: then nobody is there to see a refused step. */
export const startsAlone = (before: { trigger: string; enabled: boolean }, after: { trigger: string; enabled: boolean }) =>
  after.enabled && after.trigger !== "MANUAL" && (!before.enabled || before.trigger !== after.trigger);

/** An import comes from elsewhere: its ids name nobody here, and without them the step would run unsigned. */
export function assertNoReviewers(steps: unknown) {
  const [named] = isOrderedReviewGateEnabled() ? chosenIn(steps) : [];
  if (named) refuse(named.step, "an import cannot name reviewers. Remove them and choose them here.", "reviewers_invalid");
}

/** The saved steps as the editor read them: whoever saves an older copy would remove reviewers that somebody chose since. */
export const stepsRevision = (steps: unknown) => createHash("sha256").update(JSON.stringify(steps ?? null)).digest("hex");
/** By content: the database returns the keys of a step in its own order, and a save without a change is no part in a run. */
export const sameSteps = (a: unknown, b: unknown) => canonicalJson(JSON.parse(JSON.stringify(a))) === canonicalJson(JSON.parse(JSON.stringify(b)));
export const stepsChangedError = () => new AppError(409, "The workflow was changed in the meantime", undefined, "pipeline_steps_changed");
export function assertStepsUnchanged(read: unknown, steps: unknown) {
  if (read !== undefined && isOrderedReviewGateEnabled() && read !== stepsRevision(steps)) throw stepsChangedError();
}

/**
 * Somebody changes or switches on a pipeline that starts by itself: from now on its runs answer to this person, who then
 * cannot be a reviewer of them. Said now, because otherwise the next run would be refused with nobody there.
 */
export function assertNotOwnReviewer(actor: string, pipeline: { trigger: string; enabled: boolean; steps: unknown }) {
  if (!isOrderedReviewGateEnabled() || pipeline.trigger === "MANUAL" || !pipeline.enabled) return;
  const own = chosenIn(pipeline.steps).find(({ chosen }) => Array.isArray(chosen) && chosen.includes(actor));
  if (own) refuse(own.step, "the person a run answers for cannot review it.", "reviewer_is_requester");
}

/** Resuming a company switches all its pipelines on again: the same rule for each of them. */
export async function assertNotOwnReviewerInCompany(actor: string, tenantId: string, companyId: string) {
  if (!isOrderedReviewGateEnabled()) return;
  const alone = await prisma.pipeline.findMany({
    where: { companyId, company: { tenantId, status: "PAUSED" }, enabled: true, trigger: { not: "MANUAL" } }, select: { trigger: true, enabled: true, steps: true },
  });
  for (const pipeline of alone) assertNotOwnReviewer(actor, pipeline);
}

/**
 * For the step editor: who can be chosen, and the ones chosen earlier who can no longer approve (with a name only while they
 * are still in this company), so that they are shown as lost and never count silently.
 */
export async function reviewerChoice(tenantId: string, companyId: string, steps: unknown) {
  const db = prisma as unknown as Reader;
  const candidates = await reviewerCandidates(db, tenantId, companyId);
  const able = new Set(candidates.map(one => one.userId));
  const lost = [...new Set(chosenIn(steps).flatMap(({ chosen }) => (Array.isArray(chosen) ? chosen : [])
    .filter((id): id is string => typeof id === "string" && !able.has(id))))].slice(0, 200);
  const known = lost.length ? await db.companyMember.findMany({
    where: { tenantId, companyId, company: { tenantId }, userId: { in: lost } }, select: { user: { select: { id: true, name: true, email: true } } },
  }) : [];
  return {
    candidates,
    lost: lost.map(userId => {
      const user = known.find(row => row.user.id === userId)?.user;
      return { userId, name: user ? shownName(user) : null };
    }),
  };
}
