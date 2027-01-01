import { signedApproval } from "@braavo/core";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { commitPairedDecision, readPairedReview } from "../../lib/paired-outbox";
import { logger } from "../../lib/logger";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { phoneControlTool, settlePhoneControl } from "../approval/phone-control";
import { phonePermissionTool } from "../approval/phone-permission";
import type { ExactAction } from "../approval/exact-action";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { clickTool, needsReadableScreen, screenShows } from "../run/effect-review";
import { isBudgetRefusal } from "../spend-cap/run-budget";
import { CONFIRM_MS } from "./jobs";
import { wakeAfterClose } from "../../lib/lock-wake";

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
export const choiceSchema = z.strictObject({
  confirmed: z.literal(true), decision: z.enum(["APPROVED", "REJECTED"]),
  envelope: z.record(z.string(), z.unknown()),
});

type Tx = Prisma.TransactionClient;
/** What became of a consumed update; stored once in telegram_updates.outcome. */
export type GateOutcome = "status_pending" | "status_none" | "approved" | "rejected" | "refused";

// Production adapter: telegramGateStore (gate-store.ts). Never construct from an
// update body. peek reads, without a lock, which approval the event names. hold
// locks the user row before anything else: deleting an account does the same. take
// atomically consumes one independently authenticated event for the official bot,
// resolves the unique current account link, and locks both through commit.
// Relinking requires a fresh binding ID. Missing/ambiguous => null. current
// re-reads the same link through tx (no cache, no other connection), READ
// COMMITTED, and locks it (FOR SHARE or stronger) through commit, and finds the
// phone session that made it not revoked, so a revoke, relink, sign-out or owner
// change during verification fails closed and rolls back. settle writes the
// outcome of the consumed event in the same transaction.
export interface TelegramAuthority {
  transaction: AuthorityTransaction;
  peek(tx: Tx, updateId: string): Promise<{ approvalId: string; operation: string; userId: string; sessionId: string | null } | null>;
  hold(tx: Tx, userId: string): Promise<boolean>;
  take(tx: Tx, updateId: string): Promise<{
    event: z.infer<typeof eventSchema>;
    owner: z.infer<typeof ownerSchema>;
  } | null>;
  current(tx: Tx, bindingId: string): Promise<z.infer<typeof ownerSchema> | null>;
  settle(tx: Tx, updateId: string, outcome: GateOutcome): Promise<void>;
}

type Owner = z.infer<typeof ownerSchema>;
const sameOwner = (a: Owner, b: Owner) => a.bindingId === b.bindingId && a.botId === b.botId &&
  a.chatId === b.chatId && a.senderId === b.senderId &&
  scopeSchema.keyof().options.every(key => a.phone[key] === b.phone[key]) &&
  a.verifiedAt.getTime() === b.verifiedAt.getTime() && a.expiresAt.getTime() === b.expiresAt.getTime();

/** The authenticated phone session that signs now, its choice, and what it says it shows (`X-Braavo-Shows`; BIL-02, EK2-04). */
export type PhoneChoice = { actor: Scope; choice: unknown; shows?: string };

// The chat only asks: without `phone` the answer is at most that an approval
// waits, with it the phone's own signature decides. The approval must be bound to
// the linked account and to the phone session that signs (for a status: to one
// that is still live). Never return the review or signing material.
export async function telegramGate(source: TelegramAuthority, updateId: string, phone?: PhoneChoice) {
  try {
    if (process.env.PAIRED_PHONE_DECISIONS !== "true" || !id.safeParse(updateId).success) return null;
    const signed = phone && choiceSchema.parse(structuredClone(phone.choice));
    const signer = phone && scopeSchema.parse(phone.actor);
    let permission: unknown, clicked = false;
    const decided: { control?: ExactAction } = {};
    const answer = await source.transaction(async tx => {
      const seen = await source.peek(tx, updateId);
      const tenantId = currentTenantId();
      if (!seen || !tenantId || seen.operation !== (signed?.decision ?? "STATUS") ||
          (signer && (signer.tenantId !== tenantId || signer.userId !== seen.userId))) return null;
      const sessionId = signer?.sessionId ?? seen.sessionId;
      const actor = sessionId === null ? null : { tenantId, userId: seen.userId, sessionId };
      // The user first, then the approval and company, then the event and its link:
      // deleting an account goes the same way, also when the approval is no longer live.
      if (!await source.hold(tx, seen.userId)) return null;
      const review = actor && await readPairedReview(tx, actor, seen.approvalId);
      const record = await source.take(tx, updateId);
      if (!record) return null;
      const e = eventSchema.parse(record.event);
      const link = ownerSchema.parse(record.owner);
      if (e.updateId !== updateId || e.botId !== link.botId || e.bindingId !== link.bindingId ||
          e.chatId !== e.senderId || e.chatId !== link.chatId || e.senderId !== link.senderId ||
          e.approvalId !== seen.approvalId || e.operation !== seen.operation ||
          link.phone.tenantId !== tenantId || link.phone.userId !== seen.userId) throw new Error("Event changed");
      const refuse = async () => {
        await source.settle(tx, updateId, signed ? "refused" : "status_none");
        return null;
      };

      const fresh = async (grantExpiry?: Date) => {
        const now = (await grantClockIn(tx)).getTime();
        return link.verifiedAt <= e.issuedAt && e.issuedAt.getTime() <= now &&
          now - e.issuedAt.getTime() < (signed ? CONFIRM_MS : 60_000) && now < link.expiresAt.getTime() &&
          (!grantExpiry || now < grantExpiry.getTime());
      };
      if (!await fresh()) return refuse();
      const b = review?.binding;
      if (!actor || !review || !b?.claimedAt || b.claimedAt > e.issuedAt || b.tenantId !== actor.tenantId ||
          b.recipientUserId !== actor.userId || b.phoneSessionId !== actor.sessionId ||
          b.approvalId !== e.approvalId || b.revokedAt) return refuse();
      // Match phoneDecision's review preflight without disclosing it here.
      const { action, nonce, deviceId, keyId } = review;
      const fields = { ...actor, sessionId: b.ownerSessionId, deviceId, keyId, runId: b.runId,
        approvalId: b.approvalId, actionId: b.localActionId, actionHash: b.actionHash, nonce,
        expiresAtMs: b.expiresAt.getTime() };
      if (!signedApproval.signingInput({ ...fields, decision: "APPROVED" })) return refuse();
      const preview = { fields, companyId: b.companyId, pipelineId: b.pipelineId, surface: b.surface,
        action: { toolName: action.toolName, amountUsd: action.amountUsd, input: action.input } };
      if (Buffer.byteLength(JSON.stringify(preview)) > 16384) return refuse();
      if (signed && !await commitPairedDecision(tx, actor, e.approvalId, signed.decision, signed.envelope,
        needsReadableScreen(action) && screenShows(phone?.shows, action))) return refuse();
      // The channel owner must still hold the same link at the end. Recipient
      // role, membership and sessions were rechecked by the grant lock above.
      const still = ownerSchema.safeParse(await source.current(tx, link.bindingId));
      if (!still.success || !sameOwner(still.data, link)) throw new Error("Owner changed");
      // Expiry during verification must roll back even the signed audit write.
      if (!await fresh(b.expiresAt)) throw new Error("Expired");
      await source.settle(tx, updateId, !signed ? "status_pending" : signed.decision === "APPROVED" ? "approved" : "rejected");
      if (signed && action.toolName === phonePermissionTool) permission = action.input;
      clicked = signed !== undefined && action.toolName === clickTool;
      if (signed && action.toolName === phoneControlTool) decided.control = action;
      return { status: signed?.decision ?? "PENDING", approvalId: e.approvalId, actionHash: b.actionHash } as const;
    });
    // As in phoneDecision: the signed decision is committed, only now is a site permission copied (ONY-06 d).
    if (answer && signer && permission !== undefined) {
      const { copyPhoneVerdict } = await import("../approval/site-permission-request");
      const applied = await copyPhoneVerdict({ tenantId: signer.tenantId, userId: signer.userId }, answer.approvalId, permission)
        .catch(() => null);
      if (!applied) logger.warn({ approvalId: answer.approvalId }, "phone site permission not applied");
    }
    if (answer && signer) wakeAfterClose(signer.tenantId);
    // BIL-05, as in phoneDecision: decided, so the picture is of no more use. The answer does not wait for it.
    if (answer && signer && clicked) {
      void import("../agent/approval-frame-store").then(({ dropFrame }) => dropFrame(signer.tenantId, answer.approvalId)).catch(() => undefined);
    }
    // OTO-02, as in phoneDecision: the run goes on and the order is sent only after the commit.
    if (answer && signer && signed && decided.control) {
      await settlePhoneControl({ tenantId: signer.tenantId, userId: signer.userId }, decided.control, signed.decision)
        .catch((err: Error) => logger.error({ approvalId: answer.approvalId, err: err?.name }, "phone control not carried out"));
    }
    return answer;
  } catch (err) {
    // OTO-02, as in phoneDecision: no budget for the run. Nothing was written, the message and the card stay open, and the phone is told why.
    if (isBudgetRefusal(err)) throw err;
    return null;
  }
}
