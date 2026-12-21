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
export const START_WAIT_MS = 20_000;
type Request = { message: string; workspaceId: string; planHash: string; idempotencyKey: string };

// Production take: telegramJobStore (job-store.ts) over telegram_updates,
// telegram_job_consents and telegram_links; still OFF outside tests, and no
// route, bot or phone confirmation writes those rows yet. take runs inside transaction: it must scope lookup by
// tenant, then lock and atomically consume the verified update and its
// independent, authenticated one-job consent before returning. Consumption
// commits even when creation is refused or ambiguous, so both stay as evidence
// and the update cannot be replayed. take must also hold the unique current
// link and phone session through commit; the company OWNER membership and user
// are held here. telegramJobStore holds the link only: pairing_sessions are not
// visible to the runtime role, so the live phone session is not held yet (gap);
// start must re-authenticate that session itself. Never populate authority from Telegram text. start must use
// the authenticated jobs/start path (including plan recomputation) on another
// connection and report the HTTP status. No live transport or fallback.
export interface TelegramJobAuthority {
  transaction: AuthorityTransaction;
  take(tx: Tx, tenantId: string, updateId: string): Promise<unknown>;
  start(actor: Scope, body: Request): Promise<number>;
}

export async function createTelegramJob(source: TelegramJobAuthority | undefined, updateId: string) {
  const tenantId = currentTenantId();
  if (!tenantId || process.env.NODE_ENV !== "test" || !source || !id.safeParse(updateId).success) return false;
  try {
    return await source.transaction(async tx => {
      const taken = record.safeParse(await source.take(tx, tenantId, updateId));
      if (!taken.success) return false;
      const { event: e, owner, consent: c } = taken.data;
      const actor = owner.phone;
      if (createHash("sha256").update(e.message).digest("hex") !== c.messageDigest ||
          actor.tenantId !== tenantId || e.updateId !== updateId || e.chatId !== e.senderId ||
          Object.keys(account).some(k => {
            const key = k as keyof typeof account;
            return owner[key] !== e[key] || c[key] !== e[key];
          }) || c.phone.tenantId !== actor.tenantId || c.phone.userId !== actor.userId ||
          c.phone.sessionId !== actor.sessionId || c.updateId !== updateId ||
          c.companyId !== e.companyId || c.taskId !== e.taskId) return false;

      // FOR SHARE on the sole OWNER membership and its user until this
      // transaction ends, after jobs/start answered: removal, demotion or user
      // deletion waits for creation to finish.
      if (await currentOwner(tx, tenantId, e.companyId) !== actor.userId) return false;

      // Read the clock after the lock wait, so a delayed lock cannot start an expired consent.
      const now = (await grantClockIn(tx)).getTime();
      if (owner.verifiedAt > e.issuedAt || e.issuedAt > c.confirmedAt || c.confirmedAt.getTime() > now ||
          now - e.issuedAt.getTime() >= 60_000 || now >= owner.expiresAt.getTime() ||
          now >= c.expiresAt.getTime()) return false;

      const key = createHash("sha256").update(JSON.stringify([e.botId, updateId])).digest("hex");
      let timer: NodeJS.Timeout | undefined;
      try {
        // Answer before the interactive transaction timeout (DB_TX_TIMEOUT_MS, 30 s by
        // default) so the consumption still commits. A late answer is ambiguous:
        // evidence is kept, the hold ends and the idempotency key absorbs any retry.
        const late = new Promise<number>(resolve => { timer = setTimeout(resolve, START_WAIT_MS, 0); });
        return await Promise.race([source.start(actor, {
          message: e.message, workspaceId: e.companyId, planHash: c.planHash, idempotencyKey: "telegram:" + key,
        }), late]) === 201;
      } catch {
        // Ambiguous outcome: keep the consumed evidence; the idempotency key absorbs any retry.
        return false;
      } finally {
        clearTimeout(timer);
      }
    });
  } catch {
    return false;
  }
}
