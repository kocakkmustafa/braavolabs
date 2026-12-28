/** GUV-01: finishing a sign-in with the second step, and switching it on and off (docs/sign-in-security.md). */
import { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import type { AuthPayload } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import {
  checkCode, halfSignIn, openAppKey, sealAppKey, signInAgain, stepOf, stillTheSame, takeHandle, useCode, wrongCode,
  type Account, type GoodCode, type NewLink, type Step,
} from "../../lib/second-step";
import { endSessionsData } from "../../lib/session-version";
import { runWithTenant } from "../../lib/tenant-context";
import { matchTotp, newRecoveryCodes, newTotpKey, otpauthLink, recoveryDigest } from "../../lib/totp";
import { sendSecondStepEmail } from "../../integrations/email-templates";
import { grantClockIn } from "../approval/grant-clock";
import { holdTenant } from "../telegram/ownership";
import { issueTokenPair, revokeAllRefreshTokens } from "./auth.service";
import { comparePassword } from "./password-hash";

/** A first proof counts as fresh for this long. */
const FRESH_SECONDS = 10 * 60;
const SETUP_MS = 15 * 60 * 1000;

const alreadyOn = () => new AppError(409, "The second step is on already", undefined, "SECOND_STEP_ON");
const notOn = () => new AppError(409, "The second step is not on", undefined, "SECOND_STEP_OFF");
const freshSignIn = ({ signedInAt }: AuthPayload) =>
  signedInAt !== undefined && Math.floor(Date.now() / 1000) - signedInAt <= FRESH_SECONDS;

function log(tx: Prisma.TransactionClient, { userId, tenantId }: Account, action: string, details?: Prisma.InputJsonObject, actor = userId) {
  return tx.activityLog.create({
    data: { tenantId, actor, action: `auth.second_step.${action}`, resource: "user", resourceId: userId, ...(details ? { details } : {}) },
  });
}

const PROVIDER = { googleId: "google", githubId: "github", appleId: "apple", oidcSubject: "company" } as const;

/** The first proof was for this address and an open place: when either changed since, the sign-in starts again. */
async function writeLink(tx: Prisma.TransactionClient, { userId, tenantId }: Account, { field, subject, email, avatarUrl }: NewLink): Promise<void> {
  const { count } = await tx.user.updateMany({
    where: { id: userId, tenantId, email, OR: [{ [field]: null }, { [field]: subject }] },
    data: { [field]: subject, ...(avatarUrl ? { avatarUrl } : {}) },
  }).catch((err: unknown) => {
    // Meanwhile it belongs to another person.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw signInAgain();
    throw err;
  });
  if (count !== 1) throw signInAgain();
}

/** The handle of a half-finished sign-in and a code: the answer of an ordinary sign-in. */
export async function passSecondStep(handle: string, code: string) {
  const half = await halfSignIn(handle);
  return await runWithTenant(half.tenantId, async () => {
    const step = await stepOf(half);
    if (!stillTheSame(half, step)) throw signInAgain();
    const good = await checkCode(step, code);
    // The handle first: whoever takes it is the only one who can finish.
    if (!await takeHandle(handle)) throw signInAgain();
    await tenantTx(async (tx) => {
      if (!await useCode(tx, step, good)) throw signInAgain();
      await log(tx, half, "passed", { by: good.by, ...(half.link ? { linked: PROVIDER[half.link.field] } : {}) });
      if (half.link) await writeLink(tx, half, half.link);
    });
    const { userId, tenantId } = half;
    const { email, name, role, tokenVersion } = step.user;
    const tokens = await issueTokenPair({ userId, tenantId, role, tokenVersion }, { secondStep: good.by });
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { id: true, name: true, slug: true, plan: true } });
    return { ...tokens, user: { id: userId, email, name, role }, tenant };
  });
}

/** What the settings page shows. */
export async function secondStepState(who: AuthPayload) {
  const { userId, tenantId } = who;
  const [step, user, recoveryCodesLeft] = await Promise.all([
    stepOf(who),
    prisma.user.findFirst({ where: { id: userId, tenantId }, select: { passwordHash: true } }),
    prisma.secondStepRecoveryCode.count({ where: { userId, tenantId, usedAt: null } }),
  ]);
  const on = Boolean(step?.confirmedAt);
  return { on, recoveryCodesLeft: on ? recoveryCodesLeft : 0, password: Boolean(user?.passwordHash), codeNeeded: on && !cameByRecovery(who) };
}

/** A new key for the authenticator app. Nothing is asked at sign-in until its first code. */
export async function setUp(who: AuthPayload, password?: string): Promise<{ key: string; link: string }> {
  const { userId, tenantId } = who;
  const user = await prisma.user.findFirst({
    where: { id: userId, tenantId },
    select: { email: true, passwordHash: true, emailVerifiedAt: true, secondStep: { select: { confirmedAt: true } } },
  });
  if (!user) throw new AppError(401, "Invalid or expired token");
  if (user.secondStep?.confirmedAt) throw alreadyOn();
  // Otherwise somebody who came with a foreign address could shut out its owner, who arrives later. Also after a company
  // sign-in: there a company vouches for the address, not the mailbox.
  if (!user.emailVerifiedAt) throw new AppError(409, "Verify your e-mail address first", undefined, "VERIFY_EMAIL_FIRST");
  if (user.passwordHash) {
    if (!password || !await comparePassword(password, user.passwordHash)) throw new AppError(403, "The password is not right", undefined, "SECOND_STEP_PROOF");
  } else if (!freshSignIn(who)) {
    throw new AppError(403, "Sign out, sign in again and come back within ten minutes", undefined, "FRESH_SIGN_IN_NEEDED");
  }
  const key = newTotpKey();
  await tenantTx(async (tx) => {
    await tx.secondStep.deleteMany({ where: { userId, tenantId, confirmedAt: null } });
    const { count } = await tx.secondStep.createMany({ data: { userId, tenantId, secret: sealAppKey(key, who) }, skipDuplicates: true });
    if (count !== 1) throw alreadyOn();
  });
  return { key, link: otpauthLink(key, user.email) };
}

async function writeRecoveryCodes(tx: Prisma.TransactionClient, { userId, tenantId }: Account): Promise<string[]> {
  const codes = newRecoveryCodes();
  await tx.secondStepRecoveryCode.deleteMany({ where: { userId, tenantId } });
  await tx.secondStepRecoveryCode.createMany({ data: codes.map((code) => ({ userId, tenantId, digest: recoveryDigest(userId, code)! })) });
  return codes;
}

/** The first code switches it on. The recovery codes are in this one answer and nowhere else. */
export async function confirm(who: Account, code: string, locale?: string): Promise<string[]> {
  const { userId, tenantId } = who;
  const step = await stepOf(who);
  if (!step) throw notOn();
  if (step.confirmedAt) throw alreadyOn();
  if (Date.now() - step.createdAt.getTime() > SETUP_MS) throw new AppError(409, "This set-up has run out. Please start again", undefined, "SECOND_STEP_SETUP_EXPIRED");
  const timeStep = matchTotp(openAppKey(step), code.replace(/\s/g, ""), null);
  if (timeStep === null) throw wrongCode();
  const codes = await tenantTx(async (tx) => {
    const { count } = await tx.secondStep.updateMany({
      // The same key: another set-up may have replaced it meanwhile.
      where: { userId, tenantId, confirmedAt: null, secret: step.secret }, data: { confirmedAt: new Date(), lastStep: timeStep },
    });
    if (count !== 1) throw wrongCode();
    await log(tx, who, "on");
    return await writeRecoveryCodes(tx, who);
  });
  tell(step, "on", locale);
  return codes;
}

/** The mailbox hears of it, so an owner notices what somebody else did. Nobody waits for the mail; a refusal is reported there. */
function tell(step: Step, what: "on" | "off", locale?: string): void {
  void sendSecondStepEmail({ to: step.user.email, what, locale }).catch(() => undefined);
}

/** With a fresh code: does something to the second step and uses the code up in the same transaction. */
async function withCode<T>(who: Account, code: string | undefined, change: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const step = await stepOf(who);
  if (!step?.confirmedAt) throw notOn();
  if (!code) throw wrongCode();
  const good: GoodCode = await checkCode(step, code);
  return await tenantTx(async (tx) => {
    if (!await useCode(tx, step as Step, good)) throw wrongCode();
    return await change(tx);
  });
}

/** New recovery codes; the old ones stop. */
export async function renewRecoveryCodes(who: Account, code: string | undefined): Promise<string[]> {
  return await withCode(who, code, async (tx) => {
    await log(tx, who, "recovery_codes");
    return await writeRecoveryCodes(tx, who);
  });
}

/** The person came in with a recovery code just now: the device is lost, and it may have been the last code. */
const cameByRecovery = (who: AuthPayload) => who.byRecoveryCode === true && freshSignIn(who);

export async function switchOff(who: AuthPayload, code: string | undefined, locale?: string): Promise<void> {
  const { userId, tenantId } = who;
  const step = await stepOf(who);
  const remove = async (tx: Prisma.TransactionClient) => {
    const { count } = await tx.secondStep.deleteMany({ where: { userId, tenantId, confirmedAt: { not: null } } });
    if (count !== 1) throw notOn();
    await log(tx, who, "off");
  };
  if (!code && cameByRecovery(who)) await tenantTx(remove);
  else await withCode(who, code, remove);
  if (step) tell(step, "off", locale);
}

/** Support, after checking who asks (docs/runbooks/second-step-lost.md). Can be repeated until the sessions are over. */
export async function removeForLostDevice(who: Account, by: { reference: string; decidedBy: string }): Promise<{ removed: boolean; sessionsEnded: boolean }> {
  const { userId, tenantId } = who;
  const removed = await tenantTx(async (tx) => {
    await holdTenant(tx, tenantId);
    const { count } = await tx.secondStep.deleteMany({ where: { userId, tenantId } });
    if (!count) return false;
    // Also with the other switch off: a permission may have been given from the lost device.
    await tx.user.updateMany({ where: { id: userId, tenantId }, data: { ...endSessionsData(), authorityVersion: { increment: 1 } } });
    await tx.scopedPermission.updateMany({ where: { tenantId, userId, revokedAt: null }, data: { revokedAt: await grantClockIn(tx) } });
    // The lost device gets no more notifications, and a chat that was linked from it no more answers.
    await tx.pushSession.deleteMany({ where: { tenantId, userId } });
    await tx.device.deleteMany({ where: { userId, user: { tenantId } } });
    await tx.telegramLink.updateMany({ where: { tenantId, userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await log(tx, who, "removed", by, "system");
    return true;
  });
  let sessionsEnded = false;
  try {
    sessionsEnded = await revokeAllRefreshTokens(userId);
  } catch (err) {
    logger.error({ err }, "second step removed, but the sessions could not be ended");
  }
  return { removed, sessionsEnded };
}
