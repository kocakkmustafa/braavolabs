/**
 * GUV-01: the second step of a sign-in (docs/sign-in-security.md).
 *
 * `issueTokenPair` asks here before it gives a session. An account with a confirmed second step gets a refusal with a
 * random handle instead, and only the handle together with a code gives the session (modules/auth/second-step.ts).
 *
 * OFF unless SECOND_STEP_SIGN_IN === "true": nothing is read or asked, and stored second steps stay as they are.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { AppError } from "../middleware/error";
import { prisma } from "./db";
import { decryptForTenant, encryptForTenant } from "./encryption";
import { redis } from "./redis";
import { SECOND_STEP_REQUIRED, secondStepMessage } from "./second-step-copy";
import { runWithTenant } from "./tenant-context";
import { matchTotp, recoveryDigest } from "./totp";

export const secondStepEnabled = (): boolean => process.env.SECOND_STEP_SIGN_IN === "true";

export type Account = { userId: string; tenantId: string };
/** Which code opened: `rec` in the claims of a session that a recovery code opened. */
export type StepPassed = "app" | "recovery";

const HANDLE_SECONDS = 600;
const TRIES_OF_A_HANDLE = 5;
/** Tries with codes of the app, for the account. A recovery code cannot be guessed and is not counted here. */
const TRIES_OF_AN_ACCOUNT = [{ seconds: 15 * 60, tries: 5 }, { seconds: 24 * 60 * 60, tries: 20 }] as const;
/** For the person whatever the password is: who reads the mail can set new passwords, which start the counts above again. */
const TRIES_OF_A_PERSON = { seconds: 24 * 60 * 60, tries: 60 } as const;

const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const unavailable = () => new AppError(503, "Authentication service temporarily unavailable");
export const wrongCode = () => new AppError(400, "This code is not right or was used already", undefined, "SECOND_STEP_WRONG");
export const signInAgain = () => new AppError(400, "This sign-in has run out. Please start again", undefined, "SECOND_STEP_EXPIRED");
const tooMany = () => new AppError(429, "Too many tries. Wait a while or use a recovery code", undefined, "SECOND_STEP_TOO_MANY");

const boundTo = ({ userId }: Account) => `second-step:${userId}`;
export const sealAppKey = (plain: string, who: Account): string => encryptForTenant(plain, who.tenantId, boundTo(who));
export const openAppKey = (step: Account & { secret: string }): string => decryptForTenant(step.secret, step.tenantId, boundTo(step));

export function stepOf({ userId, tenantId }: Account) {
  return prisma.secondStep.findFirst({
    where: { userId, tenantId },
    select: {
      userId: true, tenantId: true, secret: true, confirmedAt: true, lastStep: true, createdAt: true,
      user: { select: { passwordHash: true, tokenVersion: true, email: true, name: true, role: true } },
    },
  });
}
export type Step = NonNullable<Awaited<ReturnType<typeof stepOf>>>;

/** Changes with the password, the session number and the second step, so an older half-finished sign-in is void. */
const stateOf = (step: Step, tokenVersion: number | null | undefined) =>
  digest(step.user.passwordHash, tokenVersion ?? 0, step.confirmedAt?.getTime() ?? null);

/** An account at a provider that is new to the person. It waits with the handle and is written only by the code. */
export type NewLink = { field: "googleId" | "githubId" | "appleId" | "oidcSubject"; subject: string; email: string; avatarUrl: string | null };

/**
 * Throws the question while the account has a second step. The session number is the one of the first proof. Who comes in
 * through a new provider account asks here before anything of the person changes, and hands over the link.
 */
export async function askSecondStep(who: Account & { tokenVersion?: number | null }, link?: NewLink): Promise<void> {
  if (!secondStepEnabled()) return;
  const step = await runWithTenant(who.tenantId, () => stepOf(who));
  if (!step?.confirmedAt) return;
  const handle = randomBytes(32).toString("hex");
  const record: Half = { userId: who.userId, tenantId: who.tenantId, state: stateOf(step, who.tokenVersion), ...(link ? { link } : {}) };
  try {
    await redis.set(handleKey(handle), JSON.stringify(record), "EX", HANDLE_SECONDS);
  } catch {
    throw unavailable();
  }
  throw secondStepRequired(handle);
}

export const secondStepRequired = (handle: string) =>
  new AppError(403, secondStepMessage("en"), { secondStepHandle: handle }, SECOND_STEP_REQUIRED);

export type Half = Account & { state: string; link?: NewLink };
/** Not the handle itself. Only the one-time code of a web sign-in through a provider holds it, for a minute. */
const handleKey = (handle: string) => `second-step:half:${digest(handle)}`;

/** Counts before the code is looked at, in one command with the time limit. Throws when it cannot count. */
async function countTry(key: string, seconds: number): Promise<number> {
  try {
    const done = await redis.multi().set(key, 0, "EX", seconds, "NX").incr(key).exec();
    const count = done?.[1]?.[1];
    if (typeof count === "number") return count;
  } catch { /* below */ }
  throw unavailable();
}

/** A right code was no guess. An ended count stays ended: a new one without a time limit would never end. */
const GIVE_BACK = "if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('DECR', KEYS[1]) end return 0";

/** The account a handle belongs to. Every call is a try. */
export async function halfSignIn(handle: string): Promise<Half> {
  const key = handleKey(handle);
  const tries = await countTry(`${key}:tries`, HANDLE_SECONDS);
  let raw: string | null;
  try {
    raw = await redis.get(key);
  } catch {
    throw unavailable();
  }
  if (!raw || tries > TRIES_OF_A_HANDLE) throw signInAgain();
  return JSON.parse(raw) as Half;
}

export function stillTheSame(half: Half, step: Step | null): step is Step {
  return Boolean(step?.confirmedAt) && stateOf(step!, step!.user.tokenVersion) === half.state;
}

/** False: another request finished this sign-in. */
export async function takeHandle(handle: string): Promise<boolean> {
  try {
    return Boolean(await redis.call("GETDEL", handleKey(handle)));
  } catch {
    throw unavailable();
  }
}

export type GoodCode = { by: "app"; timeStep: number } | { by: "recovery"; digest: string };

/** Looks at a code without using it up. Throws when it is wrong or when the tries are used up. */
export async function checkCode(step: Step, code: string): Promise<GoodCode> {
  const typed = code.replace(/\s/g, "");
  if (/^\d{6}$/.test(typed)) {
    // The count belongs to the password it was made under: a reset gives the tries back to the owner.
    const account = digest(step.userId, step.user.passwordHash);
    const [short, day] = TRIES_OF_AN_ACCOUNT.map((of) => ({ ...of, key: `second-step:tries:${of.seconds}:${account}` }));
    const person = { ...TRIES_OF_A_PERSON, key: `second-step:tries:person:${digest(step.userId)}` };
    // The person last: who knows only the password stops before it and cannot use it up.
    for (const { key, seconds, tries } of [short!, day!, person]) {
      if (await countTry(key, seconds) > tries) throw tooMany();
    }
    const timeStep = matchTotp(openAppKey(step), typed, step.lastStep);
    if (timeStep === null) throw wrongCode();
    // A success ends the short count. Of the long ones it gives back only its own try, never the wrong ones.
    await Promise.all([redis.del(short!.key), ...[day!, person].map(({ key }) => redis.eval(GIVE_BACK, 1, key))]).catch(() => undefined);
    return { by: "app", timeStep };
  }
  const recovery = recoveryDigest(step.userId, code);
  const { userId, tenantId } = step;
  if (!recovery || !await prisma.secondStepRecoveryCode.findFirst({
    where: { userId, tenantId, digest: recovery, usedAt: null }, select: { userId: true },
  })) throw wrongCode();
  return { by: "recovery", digest: recovery };
}

/** Uses a code up. False: another request used it, or the second step has changed since it was read. */
export async function useCode(tx: Prisma.TransactionClient, { userId, tenantId, confirmedAt }: Step, good: GoodCode): Promise<boolean> {
  const same = { userId, tenantId, confirmedAt };
  const { count } = good.by === "app"
    ? await tx.secondStep.updateMany({
      where: { ...same, OR: [{ lastStep: null }, { lastStep: { lt: good.timeStep } }] }, data: { lastStep: good.timeStep },
    })
    : await tx.secondStepRecoveryCode.updateMany({
      where: { userId, tenantId, digest: good.digest, usedAt: null, secondStep: same }, data: { usedAt: new Date() },
    });
  return count === 1;
}
