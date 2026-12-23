import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";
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
const maxSends = 5; // per person and hour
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

/** Sends a new code for this key; an earlier one stops working. */
export async function sendEnrollmentCode(actor: Actor, computerId: string, locale?: string): Promise<"sent" | "limited" | null> {
  const user = await prisma.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, emailVerifiedAt: { not: null }, role: { in: ["ADMIN", "OWNER"] } },
    select: { email: true },
  });
  if (!user) return null;
  const sends = "executor:enroll-code-sends:" + mac("sends", actor.tenantId, actor.userId);
  await bounded(redis.set(sends, "0", "EX", 3600, "NX"));
  if (await bounded(redis.incr(sends)) > maxSends) {
    // Only a counter without an end gets one: asking again must not make the wait longer.
    if (await bounded(redis.ttl(sends)) < 0) await bounded(redis.expire(sends, 3600));
    return "limited";
  }
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const key = slot(actor, computerId);
  await bounded(redis.set(key + ":tries", "0", "PX", enrollmentCodeTtlMs));
  await bounded(redis.set(key, mac("code", key, code), "PX", enrollmentCodeTtlMs));
  try {
    await sendConnectionCodeEmail({ to: user.email, code, computer: computerId.slice(-12), locale });
  } catch (err) {
    // A mail that did not go out takes none of the five. (Not below zero if the hour ended meanwhile.)
    if (await bounded(redis.decr(sends)) < 0) await bounded(redis.del(sends));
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
