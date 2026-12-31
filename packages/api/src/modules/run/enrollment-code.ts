import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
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
// In any 60 minutes, counted together at the moment of each request (SEND). Per key, so that asking for one key does not
// use up the codes of another; per person, so that no mailbox is flooded; per login a third of that. All logins without
// an id count as one. A login can go on without its id (its push session has ended), so at any moment at most ten of the
// fifteen are its own, whenever it asks: a whole key's worth stays for the others.
const maxSendsPerKey = 5;
const maxSendsPerLogin = 5;
const maxSendsPerPerson = 15;
// And in any 24 hours, because all account mails share one number a day (integrations/google-mail.ts): twice the hour's for
// a login and for a person, so the same third stays for the others.
const maxDailyPerLogin = 10;
const maxDailyPerPerson = 30;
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

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
/**
 * KEYS: the mails of one person, one entry each, "<key>:<login>:<id>" at the time of Redis, so every server counts alike.
 * ARGV: key, login, id, most per key, per login, per person in an hour, then most per login, per person in a day. All or
 * nothing: a refused request leaves no trace, so asking again does not make the wait longer.
 */
const SEND = `local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ${dayMs})
local sent = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local ofKey, ofLogin, ofPerson, loginDay, personDay = 0, 0, 0, 0, #sent / 2
for i = 1, #sent, 2 do
  local key, login = sent[i]:match('^(%x+):(%x+):')
  if login == ARGV[2] then loginDay = loginDay + 1 end
  if tonumber(sent[i + 1]) > now - ${hourMs} then
    ofPerson = ofPerson + 1
    if key == ARGV[1] then ofKey = ofKey + 1 end
    if login == ARGV[2] then ofLogin = ofLogin + 1 end
  end
end
if ofKey >= tonumber(ARGV[4]) or ofLogin >= tonumber(ARGV[5]) or ofPerson >= tonumber(ARGV[6])
  or loginDay >= tonumber(ARGV[7]) or personDay >= tonumber(ARGV[8]) then return 0 end
redis.call('ZADD', KEYS[1], now, ARGV[1] .. ':' .. ARGV[2] .. ':' .. ARGV[3])
redis.call('PEXPIRE', KEYS[1], ${dayMs})
return 1`;

/** Sends a new code for this key; an earlier one stops working. `login`: the id of the login that asks (req.auth.pushSessionId). */
export async function sendEnrollmentCode(actor: Actor, computerId: string, login: string | undefined, locale?: string): Promise<"sent" | "limited" | null> {
  const user = await prisma.user.findFirst({
    where: { id: actor.userId, tenantId: actor.tenantId, emailVerifiedAt: { not: null }, role: { in: ["ADMIN", "OWNER"] } },
    select: { email: true },
  });
  if (!user) return null;
  const sends = "executor:enroll-code-mails:" + mac("sends", actor.tenantId, actor.userId);
  const [ofKey, ofLogin, id] = [mac("sends-key", computerId), mac("sends-login", login ?? ""), randomUUID()];
  const most = [maxSendsPerKey, maxSendsPerLogin, maxSendsPerPerson, maxDailyPerLogin, maxDailyPerPerson];
  if (await bounded(redis.eval(SEND, 1, sends, ofKey, ofLogin, id, ...most)) !== 1) return "limited";
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const key = slot(actor, computerId);
  await bounded(redis.set(key + ":tries", "0", "PX", enrollmentCodeTtlMs));
  await bounded(redis.set(key, mac("code", key, code), "PX", enrollmentCodeTtlMs));
  try {
    await sendConnectionCodeEmail({ to: user.email, code, computer: computerId.slice(-12), locale });
  } catch (err) {
    // Only a mail that went out, or that may have, stays counted.
    if (!accountMailMayArrive(err)) await bounded(redis.zrem(sends, [ofKey, ofLogin, id].join(":")));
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
