import { signedApproval } from "@braavo/core";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { commitPairedDecision, readPairedReview } from "../../lib/paired-outbox";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema } from "../device-pairing/contract";

const id = scopeSchema.shape.userId;
const telegramId = z.string().regex(/^[1-9][0-9]{0,15}$/).refine(value => Number.isSafeInteger(Number(value)));
const operation = z.enum(["STATUS", "APPROVED", "REJECTED"]);
const eventSchema = z.strictObject({
  updateId: id, botId: telegramId, chatId: telegramId, senderId: telegramId,
  chatType: z.literal("private"), bindingId: id, issuedAt: z.date(),
  approvalId: z.string().regex(/^p16_[a-f0-9-]{36}$/), operation,
});
const ownerSchema = z.strictObject({
  bindingId: id, botId: telegramId, chatId: telegramId, senderId: telegramId,
  phone: scopeSchema, verifiedAt: z.date(), expiresAt: z.date(), revokedAt: z.null(),
});
const choiceSchema = z.strictObject({
  confirmed: z.literal(true), decision: z.enum(["APPROVED", "REJECTED"]),
  envelope: z.record(z.string(), z.unknown()),
});

type Tx = Prisma.TransactionClient;
// Backend-only fixture boundary. Never construct from an update body. Atomically
// consume one independently authenticated event for the official bot, resolve
// the unique current account link and authenticated phone, and lock them through
// commit. Relinking requires a fresh binding ID. Missing/ambiguous => null.
// current re-reads the same link through tx (no cache, no other connection),
// READ COMMITTED, and locks it (FOR SHARE or stronger) through commit, so a
// revoke, relink or owner change during verification fails closed and rolls back.
export interface TelegramAuthority {
  transaction: AuthorityTransaction;
  take(tx: Tx, updateId: string): Promise<{
    event: z.infer<typeof eventSchema>;
    owner: z.infer<typeof ownerSchema>;
  } | null>;
  current(tx: Tx, bindingId: string): Promise<z.infer<typeof ownerSchema> | null>;
}

type Owner = z.infer<typeof ownerSchema>;
const sameOwner = (a: Owner, b: Owner) => a.bindingId === b.bindingId && a.botId === b.botId &&
  a.chatId === b.chatId && a.senderId === b.senderId &&
  scopeSchema.keyof().options.every(key => a.phone[key] === b.phone[key]) &&
  a.verifiedAt.getTime() === b.verifiedAt.getTime() && a.expiresAt.getTime() === b.expiresAt.getTime();

// No route, transport or production adapter. Only the paired phone supplies
// confirmation and a signature. Never return the review or signing material.
export async function telegramGate(source: TelegramAuthority, updateId: string, choice?: unknown) {
  try {
    if (process.env.NODE_ENV !== "test" || process.env.PAIRED_PHONE_DECISIONS !== "true" ||
        !id.safeParse(updateId).success) return null;
    const signed = choice === undefined ? undefined : choiceSchema.parse(structuredClone(choice));
    return await source.transaction(async tx => {
      const record = await source.take(tx, updateId);
      if (!record) return null;
      const e = eventSchema.parse(record.event);
      const link = ownerSchema.parse(record.owner);
      const actor = link.phone;
      if (e.updateId !== updateId || e.botId !== link.botId || e.bindingId !== link.bindingId ||
          e.chatId !== e.senderId || e.chatId !== link.chatId || e.senderId !== link.senderId ||
          actor.tenantId !== currentTenantId() || e.operation !== (signed?.decision ?? "STATUS")) return null;

      const fresh = async (grantExpiry?: Date) => {
        const now = (await grantClockIn(tx)).getTime();
        return link.verifiedAt <= e.issuedAt && e.issuedAt.getTime() <= now &&
          now - e.issuedAt.getTime() < 60_000 && now < link.expiresAt.getTime() &&
          (!grantExpiry || now < grantExpiry.getTime());
      };
      if (!await fresh()) return null;
      const review = await readPairedReview(tx, actor, e.approvalId);
      const b = review?.binding;
      if (!review || !b?.claimedAt || b.claimedAt > e.issuedAt || b.tenantId !== actor.tenantId ||
          b.recipientUserId !== actor.userId || b.phoneSessionId !== actor.sessionId ||
          b.approvalId !== e.approvalId || b.revokedAt) return null;
      // Match phoneDecision's review preflight without disclosing it here.
      const { action, nonce, deviceId, keyId } = review;
      const fields = { ...actor, sessionId: b.ownerSessionId, deviceId, keyId, runId: b.runId,
        approvalId: b.approvalId, actionId: b.localActionId, actionHash: b.actionHash, nonce,
        expiresAtMs: b.expiresAt.getTime() };
      if (!signedApproval.signingInput({ ...fields, decision: "APPROVED" })) return null;
      const preview = { fields, companyId: b.companyId, pipelineId: b.pipelineId, surface: b.surface,
        action: { toolName: action.toolName, amountUsd: action.amountUsd, input: action.input } };
      if (Buffer.byteLength(JSON.stringify(preview)) > 16384) return null;
      if (signed && !await commitPairedDecision(tx, actor, e.approvalId, signed.decision, signed.envelope)) return null;
      // The channel owner must still hold the same link at the end. Recipient
      // role, membership and sessions were rechecked by the grant lock above.
      const still = ownerSchema.safeParse(await source.current(tx, link.bindingId));
      if (!still.success || !sameOwner(still.data, link)) throw new Error("Owner changed");
      // Expiry during verification must roll back even the signed audit write.
      if (!await fresh(b.expiresAt)) throw new Error("Expired");
      return { status: signed?.decision ?? "PENDING" } as const;
    });
  } catch {
    return null;
  }
}
