/**
 * One press is paid once. A client puts one id per press on a request that costs money (`?once=<uuid>`). When the answer is
 * lost on the way and the same press arrives again, nothing is started or paid a second time: the person gets the first
 * answer, or hears that the first request is still running. Without an id a request works as before.
 *
 * - The claim is an activity row whose primary key is derived from workspace, person and id. The database takes it in one
 *   step, so of two arrivals at the same moment only one goes on. Rows are only added, never changed: `paid.request` when
 *   the work starts, `paid.request.end` with the outcome. They hold hashes and the outcome, no text of the request.
 * - The id counts only for the same content (address and body). Address and body are hashed together with the id, which is
 *   random and not stored, so the row says nothing about the text.
 * - The answer itself is kept encrypted in Redis for `KEEP_SECONDS`. Those over `SMALL` (speech) share a few fixed places, so
 *   they do not pile up there: one that was displaced is reported as done and no longer held, it is not made again.
 * - `idsOnly`: the answer holds no content, only ids. It then stays with the outcome and outlives Redis.
 * - A process that dies in the middle stops its sign of life. When that stays away for longer than the time between two signs,
 *   and Redis takes writes (a full one loses the signs of work that goes on), the outcome is unknown: it may have been paid, and the
 *   person decides with a new press.
 *
 * The id is in the address, not in a header or the body: older servers ignore it, bodies that refuse unknown fields stay as
 * they are. Place it after the checks of who is asking and
 * before the hourly limit: a repeat costs nothing and uses no place.
 */
import { createHash } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { decryptForTenant, encryptForTenant } from "../lib/encryption";
import { logger } from "../lib/logger";
import { redis } from "../lib/redis";
import { canonical } from "../modules/run/executor-contract";
import { AppError } from "./error";

export const PAID_ONCE_CODE = {
  invalid: "REQUEST_ID_INVALID",
  reused: "REQUEST_ID_REUSED",
  running: "REQUEST_RUNNING",
  gone: "REQUEST_RESULT_GONE",
  unknown: "REQUEST_OUTCOME_UNKNOWN",
} as const;
export const PAID_ONCE_ACTION = { start: "paid.request", end: "paid.request.end" } as const;

const KEEP_SECONDS = 15 * 60;
const SMALL = 64 * 1024;
const LARGE = 12 * 1024 * 1024;
const LARGE_PLACES = 4;
const REDIS_MS = 1_500;
const BEAT_SECONDS = 60;
/** No handler works this long; a request that never answers stops counting as running. */
const LONGEST_MS = 30 * 60 * 1000;
/** How long a repeat waits for the first answer before it is told to ask again. Changed only by tests. */
export const paidOnceTiming = {
  waitMs: 20_000, pollMs: 500, silentMs: BEAT_SECONDS * 1000,
  /** Longer than the time between two signs of life, shorter than `waitMs`. */
  quietMs: (BEAT_SECONDS * 1000) / 4 + 2 * REDIS_MS,
};

/** On every answer that belongs to the id: "false" on the first one, "true" when it is given again. */
const ANSWERED_HEADER = "Idempotency-Replayed";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const runningKey = (id: string) => `paid-once:running:${id}`;
const resultKey = (id: string) => `paid-once:result:${id}`;
const largeKey = (id: string) => `paid-once:large:${parseInt(id.slice(-8), 16) % LARGE_PLACES}`;

/** The shared client queues commands while Redis is away; a request must not hang on that. */
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Redis did not answer in time")), REDIS_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

interface Press { id: string; tenantId: string; userId: string; operation: string; content: string }
interface Outcome { status: number; body?: string }

/** Keep the answer for a repeat. False: not kept, a repeat then hears that the work is done. */
async function hold(press: Press, text: string): Promise<boolean> {
  if (text.length > LARGE) return false;
  try {
    const sealed = encryptForTenant(text, press.tenantId, press.id);
    if (sealed.length <= SMALL) await inTime(redis.set(resultKey(press.id), sealed, "EX", KEEP_SECONDS));
    else if (sealed.length <= LARGE) await inTime(redis.set(largeKey(press.id), press.id + sealed, "EX", KEEP_SECONDS));
    else return false;
    return true;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : "unknown", operation: press.operation }, "The answer of a paid request could not be kept");
    return false;
  }
}

async function held(press: Press): Promise<string | null> {
  try {
    let sealed = await inTime(redis.get(resultKey(press.id)));
    if (sealed === null) {
      const large = await inTime(redis.get(largeKey(press.id)));
      sealed = large?.startsWith(press.id) ? large.slice(press.id.length) : null;
    }
    return sealed === null ? null : decryptForTenant(sealed, press.tenantId, press.id);
  } catch {
    return null;
  }
}

const row = (press: Press, end: boolean, details: Prisma.InputJsonObject) => ({
  id: end ? `${press.id}_end` : press.id, tenantId: press.tenantId, actor: press.userId,
  action: end ? PAID_ONCE_ACTION.end : PAID_ONCE_ACTION.start,
  resource: "paid_request", resourceId: press.id, details: { operation: press.operation, ...details },
});

/** A refusal can repeat words of the request or of a provider: on record is only its code, the words live in Redis. */
function refusal(body: unknown): string {
  const code = (body as { code?: unknown } | null | undefined)?.code;
  return JSON.stringify({ error: "The first request ended with an error. Its words are no longer held.", ...(typeof code === "string" ? { code: code.slice(0, 100) } : {}) });
}

/** The first arrival: goes on, and its answer is kept before it is sent. */
function lead(press: Press, res: Response, idsOnly: boolean): void {
  const beat = () => void inTime(redis.set(runningKey(press.id), "1", "EX", BEAT_SECONDS)).catch(() => undefined);
  const startedAt = Date.now();
  beat();
  const timer = setInterval(() => {
    if (Date.now() - startedAt > LONGEST_MS) clearInterval(timer);
    else beat();
  }, (BEAT_SECONDS * 1000) / 4);
  timer.unref();

  let settled = false;
  const settle = async (status: number, body: unknown, text: string | undefined) => {
    settled = true;
    const kept = text !== undefined && await hold(press, text);
    const lasting = status < 400 ? (idsOnly ? text : undefined) : refusal(body);
    await prisma.activityLog.create({ select: { id: true }, data: row(press, true, { status, kept, ...(lasting !== undefined ? { body: lasting } : {}) }) })
      .catch((err: unknown) => logger.error({ err, operation: press.operation }, "The outcome of a paid request could not be recorded"));
    clearInterval(timer);
    await inTime(redis.del(runningKey(press.id))).catch(() => undefined);
  };

  // Every answer goes through here: that of the handler, of the hourly limit and of the error handler.
  const send = res.json.bind(res);
  res.json = (body: unknown) => {
    if (settled) return res; // An error after the answer: the answer is on its way.
    const status = res.statusCode;
    const text = JSON.stringify(body);
    void settle(status, body, text).finally(() => {
      res.status(status);
      // The client gives the id up on this mark, whatever the answer says: from now on the id only repeats it.
      res.set(ANSWERED_HEADER, "false");
      send(body);
    });
    return res;
  };
  res.once("finish", () => { if (!settled) void settle(res.statusCode, undefined, undefined); });
}

async function outcomeOf(press: Press): Promise<Outcome | null> {
  const end = await prisma.activityLog.findFirst({
    where: { id: `${press.id}_end`, tenantId: press.tenantId, actor: press.userId, action: PAID_ONCE_ACTION.end }, select: { details: true },
  });
  if (!end) return null;
  const { status, body } = end.details as { status?: unknown; body?: unknown };
  return { status: typeof status === "number" ? status : 0, ...(typeof body === "string" ? { body } : {}) };
}

const refuse = (code: string, message: string) => new AppError(409, message, undefined, code);

/** A full Redis still answers reads, but no sign of life gets in. */
const takesWrites = (press: Press) => inTime(redis.set(`${runningKey(press.id)}:probe`, "1", "EX", 1)).then(() => true, () => false);

/** A repeat: waits for the first answer and gives it, and never starts anything. */
async function follow(press: Press, res: Response): Promise<void> {
  const first = await prisma.activityLog.findFirst({
    where: { id: press.id, tenantId: press.tenantId, actor: press.userId, action: PAID_ONCE_ACTION.start }, select: { details: true, createdAt: true },
  });
  if ((first?.details as { content?: unknown } | undefined)?.content !== press.content) {
    throw refuse(PAID_ONCE_CODE.reused, "This request id was already used for something else. Nothing was started.");
  }
  const deadline = Date.now() + paidOnceTiming.waitMs;
  let quietSince: number | undefined;
  for (;;) {
    let outcome = await outcomeOf(press);
    if (!outcome && Date.now() - first!.createdAt.getTime() > paidOnceTiming.silentMs) {
      // An unreadable Redis is no proof that the work ended.
      const alive = await inTime(redis.exists(runningKey(press.id))).catch(() => 1);
      // The silence counts only while a sign could have got in.
      if (alive || !await takesWrites(press)) quietSince = undefined;
      else quietSince ??= Date.now();
      if (quietSince !== undefined && Date.now() - quietSince >= paidOnceTiming.quietMs) {
        outcome = await outcomeOf(press); // It may have ended between the two reads.
        if (!outcome) throw refuse(PAID_ONCE_CODE.unknown, "The first request was interrupted. It may have been paid. Start again only if you want to pay for a new one.");
      }
    }
    if (outcome) {
      const text = await held(press) ?? outcome.body;
      if (text === undefined) throw refuse(PAID_ONCE_CODE.gone, "This request was already carried out and paid. Its answer is no longer held. Start again only if you want to pay for a new one.");
      res.set("Cache-Control", "private, no-store");
      res.set(ANSWERED_HEADER, "true");
      res.status(outcome.status).type("application/json").send(text);
      return;
    }
    if (res.destroyed) return;
    if (Date.now() >= deadline) {
      res.set("Retry-After", "5");
      throw refuse(PAID_ONCE_CODE.running, "The first request is still running. Nothing was started a second time.");
    }
    await new Promise(resolve => setTimeout(resolve, paidOnceTiming.pollMs));
  }
}

/** The id of this press, or undefined. */
export const pressIdOf = (req: Request): string | undefined => typeof req.query.once === "string" ? req.query.once : undefined;

// `any` for the same reason as authMiddleware: beside a real handler a typed one would widen its route parameters.
/** What is asked for. The yes to an offered cost limit is not part of it: the same start pressed again brings a newer yes, or none. */
function work(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body ?? null;
  const { costConsent: _yes, ...asked } = body as Record<string, unknown>;
  return asked;
}

export function paidOnce(operation: string, { idsOnly = false } = {}): RequestHandler<any, any, any, any> {
  return async function paidOnceGate(req, res, next) {
    if (req.query.once === undefined) return next();
    try {
      const once = req.query.once;
      if (typeof once !== "string" || !UUID.test(once)) {
        throw new AppError(400, "The request id must be one UUID", undefined, PAID_ONCE_CODE.invalid);
      }
      const { tenantId, userId } = req.auth!;
      const key = once.toLowerCase();
      const press: Press = {
        id: `once_${sha256([tenantId, userId, key])}`, tenantId, userId, operation,
        content: sha256([key, req.method, req.baseUrl + req.path, canonical(work(req.body))]),
      };
      const claim = await prisma.activityLog.createMany({ data: [row(press, false, { content: press.content })], skipDuplicates: true });
      if (claim.count === 0) return await follow(press, res);
      lead(press, res, idsOnly);
    } catch (err) {
      return next(err);
    }
    next();
  };
}
