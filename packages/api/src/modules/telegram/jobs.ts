import { createHash } from "node:crypto";
import { z } from "zod";
import { currentTenantId } from "../../lib/tenant-context";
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

type Request = { message: string; workspaceId: string; planHash: string; idempotencyKey: string };

// Test adapters only. take must scope lookup by tenant before
// atomically consuming the verified update and its
// independent, authenticated one-job consent before returning. Retain both as
// evidence, even on ambiguous failure. Hold the unique current link, session
// and membership through start. Never populate authority from Telegram text.
// start must use the authenticated jobs/start path (including plan recomputation)
// and report the HTTP status. No live transport or fallback.
export interface TelegramJobAuthority {
  take(tenantId: string, updateId: string): Promise<unknown>;
  start(actor: Scope, body: Request): Promise<number>;
}

export async function createTelegramJob(source: TelegramJobAuthority | undefined, updateId: string) {
  const tenantId = currentTenantId();
  if (!tenantId || process.env.NODE_ENV !== "test" || !source || !id.safeParse(updateId).success) return false;
  try {
    const { event: e, owner, consent: c } = record.parse(await source.take(tenantId, updateId));
    const actor = owner.phone;
    if (createHash("sha256").update(e.message).digest("hex") !== c.messageDigest ||
        actor.tenantId !== tenantId || e.updateId !== updateId || e.chatId !== e.senderId ||
        Object.keys(account).some(k => {
          const key = k as keyof typeof account;
          return owner[key] !== e[key] || c[key] !== e[key];
        }) || c.phone.tenantId !== actor.tenantId || c.phone.userId !== actor.userId ||
        c.phone.sessionId !== actor.sessionId || c.updateId !== updateId ||
        c.companyId !== e.companyId || c.taskId !== e.taskId) return false;

    const now = Date.now();
    if (owner.verifiedAt > e.issuedAt || e.issuedAt > c.confirmedAt || c.confirmedAt.getTime() > now ||
        now - e.issuedAt.getTime() >= 60_000 || now >= owner.expiresAt.getTime() ||
        now >= c.expiresAt.getTime()) return false;

    const key = createHash("sha256").update(JSON.stringify([e.botId, updateId])).digest("hex");
    return await source.start(actor, {
      message: e.message, workspaceId: e.companyId, planHash: c.planHash, idempotencyKey: "telegram:" + key,
    }) === 201;
  } catch {
    return false;
  }
}
