import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentOwner } from "../../lib/run-loop-store";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema, type Scope } from "../device-pairing/contract";

const id = scopeSchema.shape.userId;
const telegramId = z.string().regex(/^[1-9][0-9]{0,15}$/).refine(v => Number.isSafeInteger(Number(v)));
const account = { botId: telegramId, senderId: telegramId, chatId: telegramId, bindingId: id };
const target = { updateId: id, companyId: id, taskId: id, operation: z.literal("CREATE_JOB") };
const record = z.strictObject({
  event: z.strictObject({
    ...account, ...target, chatType: z.literal("private"), verified: z.literal(true),
    issuedAt: z.date(), message: z.string().min(1).max(4000).refine(v => v === v.trim() && !v.includes("\0") && Buffer.from(v).toString() === v),
  }),
  owner: z.strictObject({
    ...account, phone: scopeSchema, verifiedAt: z.date(), expiresAt: z.date(), revokedAt: z.null(),
  }),
  consent: z.strictObject({
    ...account, ...target, phone: scopeSchema, messageDigest: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true), confirmedAt: z.date(),
    expiresAt: z.date(), revokedAt: z.null(), planHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  }),
});

type Tx = Prisma.TransactionClient;
/** From the start of the transaction to the last moment a jobs/start answer still counts. */
export const START_WAIT_MS = 20_000;
/** With less left nothing starts: start first reads the phone session, which is given up after 7 s (PHONE_CHECK_MS). */
export const MIN_START_MS = 10_000;
type Request = { message: string; workspaceId: string; planHash: string; idempotencyKey: string };

/**
 * How long after its message a job can still be confirmed on the phone: opening the app, signing in and
 * reading the plan takes minutes. A message must still arrive within a minute of being written (webhook.ts).
 */
export const CONFIRM_MS = 10 * 60_000;

/** Jobs one process may be creating at once; see createTelegramJob. */
export const MAX_STARTING = 2;
let starting = 0;
const startsFull = () => starting >= MAX_STARTING;
/** The messages this process is making a job of. The row itself is locked only after the person and their phone were checked. */
const underWay = new Map<string, number>();
const messageKey = (tenantId: string, updateId: string) => JSON.stringify([tenantId, updateId]);
export const startsNow = (tenantId: string, updateId: string) => underWay.has(messageKey(tenantId, updateId));

/** What became of a consumed update; stored once in telegram_updates.outcome. */
export type TelegramOutcome = "authority_refused" | "started" | "start_replayed" | "start_refused" | "start_ambiguous";

// Production take: telegramJobStore (job-store.ts) over telegram_updates,
// telegram_job_consents and telegram_links. take runs
// inside transaction: it must scope lookup by tenant, then lock and atomically
// consume the verified update and its independent, authenticated one-job consent
// before returning. Consumption commits even when creation is refused or
// ambiguous, so both stay as evidence and the update cannot be replayed. take
// must also hold the unique current link through commit, and the tenant and company
// (ownership.ts); the company OWNER membership and user are held here. pairing_sessions are not visible to the
// runtime role, so start must re-authenticate the confirming phone session itself: use
// startWithLivePhone (phone-session.ts), which relies on the user row held here. The
// phone in the record is the one that made the link, not the one that confirms.
// settle records the outcome in the same transaction. Never populate authority
// from Telegram text. start must use the authenticated jobs/start path (including
// plan recomputation) on another connection and report the HTTP status. No live
// transport or fallback.
export interface TelegramJobAuthority {
  transaction: AuthorityTransaction;
  take(tx: Tx, tenantId: string, updateId: string): Promise<unknown>;
  start(actor: Scope, body: Request): Promise<number>;
  settle?(tx: Tx, tenantId: string, updateId: string, outcome: TelegramOutcome): Promise<void>;
  /** The yes to a question that waits (waiting.ts): its age is no limit, and a start refused for certain leaves it open. */
  waits?: boolean;
}

/** Rolls back the refused yes to a waiting question: the start said no, or it is not what the person was shown any more. */
export class StartRefused extends Error {}

/** Nothing was tried: this process is already creating as many jobs as it may. */
export class NotTried extends Error {}

/** The key of the one run a message can make. */
export const telegramRunKey = (botId: string, updateId: string) =>
  "telegram:" + createHash("sha256").update(JSON.stringify([botId, updateId])).digest("hex");

/**
 * A place among the starts of this process, for one that stores a consent first. `take` throws NotTried when there is none; taken inside
 * the consent's transaction, a consent is only ever stored together with a place, so none stays behind for a job that was not tried.
 */
export function startPlace() {
  let held = false;
  return {
    take() {
      if (held) return;
      if (startsFull()) throw new NotTried();
      starting++;
      held = true;
    },
    free() {
      if (held) starting--;
      held = false;
    },
  };
}

/** `placed`: the caller holds a place (startPlace) and frees it. */
export async function createTelegramJob(source: TelegramJobAuthority | undefined, updateId: string, placed = false) {
  const tenantId = currentTenantId();
  if (!tenantId || !source || !id.safeParse(updateId).success) return false;
  // Each creation holds one connection while jobs/start needs others. Refuse
  // before take, so a busy process never spends a consent on a starved start.
  const place = startPlace();
  if (!placed) place.take();
  const key = messageKey(tenantId, updateId);
  underWay.set(key, (underWay.get(key) ?? 0) + 1);
  try {
    return await source.transaction(async tx => {
      const began = Date.now();
      const taken = await source.take(tx, tenantId, updateId);
      if (!taken) return false;
      const outcome = await attempt(source, tx, tenantId, updateId, taken, began + START_WAIT_MS);
      if (source.waits && outcome === "start_refused") throw new StartRefused();
      await source.settle?.(tx, tenantId, updateId, outcome);
      return outcome === "started";
    });
  } catch (error) {
    if (error instanceof StartRefused) throw error;
    return false;
  } finally {
    place.free();
    const others = underWay.get(key)! - 1;
    if (others) underWay.set(key, others); else underWay.delete(key);
  }
}

async function attempt(
  source: TelegramJobAuthority, tx: Tx, tenantId: string, updateId: string, consumed: unknown, deadline: number,
): Promise<TelegramOutcome> {
  const taken = record.safeParse(consumed);
  if (!taken.success) return "authority_refused";
  const { event: e, owner, consent: c } = taken.data;
  const actor = owner.phone;
  if (createHash("sha256").update(e.message).digest("hex") !== c.messageDigest ||
      actor.tenantId !== tenantId || e.updateId !== updateId || e.chatId !== e.senderId ||
      Object.keys(account).some(k => {
        const key = k as keyof typeof account;
        return owner[key] !== e[key] || c[key] !== e[key];
      }) || c.phone.tenantId !== actor.tenantId || c.phone.userId !== actor.userId ||
      c.phone.sessionId !== actor.sessionId || c.updateId !== updateId ||
      c.companyId !== e.companyId || c.taskId !== e.taskId) return "authority_refused";

  // FOR SHARE on the sole OWNER membership and its user until this
  // transaction ends, after jobs/start answered: removal, demotion or user
  // deletion waits for creation to finish.
  if (await currentOwner(tx, tenantId, e.companyId) !== actor.userId) return "authority_refused";

  // Read the clock after the lock wait, so a delayed lock cannot start an expired consent.
  const now = (await grantClockIn(tx)).getTime();
  if (owner.verifiedAt > e.issuedAt || e.issuedAt > c.confirmedAt || c.confirmedAt.getTime() > now ||
      (!source.waits && now - e.issuedAt.getTime() >= CONFIRM_MS) || now >= owner.expiresAt.getTime() ||
      now >= c.expiresAt.getTime()) return "authority_refused";

  // Lock waits used too much of the budget: roll back, so nothing is consumed and
  // no job can be started after the locks held here are gone.
  const left = deadline - Date.now();
  if (left < MIN_START_MS) throw new Error("No time left to start");

  const idempotencyKey = telegramRunKey(e.botId, updateId);
  let timer: NodeJS.Timeout | undefined;
  try {
    // Answer before the interactive transaction timeout (DB_TX_TIMEOUT_MS, 30 s by
    // default) so the consumption still commits. A late answer is ambiguous:
    // evidence is kept, the hold ends and the idempotency key absorbs any retry.
    const late = new Promise<null>(resolve => { timer = setTimeout(resolve, left, null); });
    const status = await Promise.race([source.start(actor, {
      message: e.message, workspaceId: e.companyId, planHash: c.planHash, idempotencyKey,
    }), late]);
    // 5xx may follow a created run (a failed enqueue leaves one behind).
    if (status === null || status >= 500) return "start_ambiguous";
    if (status === 201) return "started";
    // A refusal is about this try only. An earlier one may have made the run and then lost its own
    // commit, and jobs/start can refuse (a changed plan) before it looks for that run.
    return status === 200 || await tx.run.findFirst({ where: { tenantId, idempotencyKey }, select: { id: true } })
      ? "start_replayed" : "start_refused";
  } catch {
    // Ambiguous outcome: keep the consumed evidence; the idempotency key absorbs any retry.
    return "start_ambiguous";
  } finally {
    clearTimeout(timer);
  }
}
