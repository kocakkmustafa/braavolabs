import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";
import { accountMailMayArrive } from "../../integrations/account-mail";
import { sendConnectionCodeEmail } from "../../integrations/email-templates";
import { prisma } from "../../lib/db";
import { redis } from "../../lib/redis";
import type { Actor } from "./executor-contract";

// EK1-06 step-up at enrollment (executor-contract.md, "Enrollment code"). An
// access token alone must not be enough to enroll a computer key: the code goes
// to the person's verified address, which a stolen session does not open.
// Everything lives in Redis and fails closed: no store, no code, no enrollment.

export const enrollmentCodeEnabled = () => process.env.ENROLLMENT_CODE === "true";
export const enrollmentCodeTtlMs = 600_000;
const maxTries = 5;
// An hour. Per key, so that asking for one key does not use up the codes of another;
// per person, so that no mailbox is flooded; and per login a third of that. All logins without an
// id share one place. A login can go on without its id (its push session has ended), so it can take
// from two places, ten in all: a whole key's worth stays for the others.
const maxSendsPerKey = 5;
const maxSendsPerLogin = 5;
const maxSendsPerPerson = 15;
const storeTimeoutMs = 1_500;

// The shared client queues commands while it is offline.
async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("store timeout")), storeTimeoutMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const mac = (...parts: string[]) =>
  createHmac("sha256", env.JWT_SECRET).update(JSON.stringify(["braavo.enrollment-code", 1, ...parts]), "utf8").digest("hex");
// The computer id is derived from tenant, user and public key, so a code belongs to exactly one key.
const slot = (a: Actor, computerId: string) => "executor:enroll-code:" + mac("slot", a.tenantId, a.userId, computerId);

/** Counts one more in this hour; false when there were too many already. */
async function countSend(counter: string, max: number): Promise<boolean> {
  await bounded(redis.set(counter, "0", "EX", 3600, "NX"));
  if (await bounded(redis.incr(counter)) <= max) return true;
  // Only a counter without an end gets one: asking again must not make the wait longer.
  if (await bounded(redis.ttl(counter)) < 0) await bounded(redis.expire(counter, 3600));
  return false;
}

/** Sends a new code for this key; an earlier one stops working. `login`: the id of the login that asks (req.auth.pushSessionId). */
export async function sendEnrollmentCode(actor: Actor, computerId: string, login: string | undefined, locale?: string): Promise<"sent" | "limited" | null> {
  const user = await prisma.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, emailVerifiedAt: { not: null }, role: { in: ["ADMIN", "OWNER"] } },
    select: { email: true },
  });
  if (!user) return null;
  const counter = (...of: string[]) => "executor:enroll-code-sends:" + mac("sends", actor.tenantId, actor.userId, ...of);
  // The narrow ones first: a key or a login over its own limit takes nothing from the person's.
  const counters = [[counter(computerId), maxSendsPerKey], [counter("login", login ?? ""), maxSendsPerLogin], [counter(), maxSendsPerPerson]] as const;
  // Only a mail that went out, or that may have, stays counted. (Not below zero if the hour ended meanwhile.)
  const giveBack = async (names: string[]) => {
    for (const name of names) if (await bounded(redis.decr(name)) < 0) await bounded(redis.del(name));
  };
  const raised: string[] = [];
  for (const [name, max] of counters) {
    raised.push(name);
    if (await countSend(name, max)) continue;
    await giveBack(raised);
    return "limited";
  }
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const key = slot(actor, computerId);
  await bounded(redis.set(key + ":tries", "0", "PX", enrollmentCodeTtlMs));
  await bounded(redis.set(key, mac("code", key, code), "PX", enrollmentCodeTtlMs));
  try {
    await sendConnectionCodeEmail({ to: user.email, code, computer: computerId.slice(-12), locale });
  } catch (err) {
    if (!accountMailMayArrive(err)) await giveBack(raised);
    throw err;
  }
  return "sent";
}

/** True once for the right code. Every try counts, and is counted before the comparison, so parallel guesses share the five. */
export async function spendEnrollmentCode(actor: Actor, computerId: string, code: string): Promise<boolean> {
  const key = slot(actor, computerId);
  try {
    const tries = await bounded(redis.incr(key + ":tries"));
    const saved = await bounded(redis.get(key));
    if (tries > maxTries || !saved) {
      await bounded(redis.del(key));
      await bounded(redis.pexpire(key + ":tries", enrollmentCodeTtlMs));
      return false;
    }
    const given = Buffer.from(mac("code", key, code));
    const right = Buffer.from(saved);
    if (given.length !== right.length || !timingSafeEqual(given, right)) return false;
    return await bounded(redis.del(key)) === 1;
  } catch {
    return false;
  }
}
