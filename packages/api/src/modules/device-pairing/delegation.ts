import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { Binding, Scope, scopeSchema } from "./contract";
import { beginSchema, decisionSchema, fingerprint, possessionInput, proveSchema, reviewSchema } from "./delegation-contract";
import { Challenge, PairingProtocol, unavailable, type Operation as PairingOperation } from "./service";

type Action = z.infer<typeof decisionSchema>["decision"];
type Operation = "begin" | "prove" | "review" | "decide";
export type Intent = Readonly<Binding & {
  challenge: Readonly<Challenge>;
  phoneSession: string;
  intentId: string;
  publicKey: string;
  createdAt: number;
}>;
export type Reviewed = Intent & { readonly reviewedAt: number };
const receiptSchema = z.strictObject({
  ...scopeSchema.shape,
  receiptId: scopeSchema.shape.sessionId,
  purposeHash: z.string().regex(/^[0-9a-f]{64}$/),
  verifiedAt: z.number().int().positive(),
});
type Receipt = z.infer<typeof receiptSchema>;

export interface DelegationAuthority<Context> {
  // Server context only. Resolve a live authenticated principal, never a body field.
  session(context: Context, op: Operation | Exclude<PairingOperation, "enroll">): Promise<Scope | null>;
  // Independently verified, explicit owner action after review. Look up an
  // existing purpose-bound step-up, never mint a receipt from the request.
  stepUp(context: Context, purposeHash: string): Promise<Receipt | null>;
}

export interface DelegationStore {
  challenge(account: Pick<Scope, "tenantId" | "userId">, hash: string): Promise<Challenge | null>;
  // All transitions are conditional on identical immutable intent, live distinct
  // sessions and unused challenge at DB time. No QR, signature or push identity.
  begin(intent: Intent): Promise<boolean>;
  pending(phone: Scope, intentId: string): Promise<Intent | null>;
  prove(intent: Intent): Promise<boolean>;
  // Only proven intents. Record first owner review time, never extend on retry.
  review(owner: Scope, hash: string): Promise<Reviewed | null>;
  reviewed(owner: Scope, intentId: string): Promise<Reviewed | null>;
  // In ONE privileged transaction lock/recheck both sessions, pending challenge,
  // matching reviewed intent, fresh verified receipt and DB time. Consume receipt
  // and close intent once. DENY creates no credential. APPROVE must insert the
  // exact #617 candidate or roll back everything. Final enrollment still uses
  // #615/#617 with both live sessions rechecked at that write.
  decideOnce(intent: Reviewed, receipt: Receipt, decision: Action,
    grant: { authorizedAt: number; validUntil: number } | null): Promise<boolean>;
}

export function ownerPurpose(row: Reviewed, action: Action): string {
  const c = row.challenge;
  const bytes = JSON.stringify(["braavo.pairing-owner", 1, action, row.intentId,
    c.tenantId, c.userId, c.sessionId, row.phoneSession, c.challengeHash,
    row.deviceId, row.keyId, fingerprint(row.publicKey), c.expiresAtMs, row.reviewedAt]);
  return createHash("sha256").update(bytes).digest("hex");
}

const invalid = { status: 400, body: { error: "invalid" } } as const;
const denied = { status: 403, body: { error: "denied" } } as const;
const ok = <T>(body: T) => ({ status: 200, body } as const);
const lifetime = 60_000;

function matches(row: Intent, actor: Scope, side: "phone" | "owner", time: number) {
  const c = row.challenge;
  return c.version === 1 && c.consumedAtMs === null && c.tenantId === actor.tenantId &&
    c.userId === actor.userId && c.sessionId !== row.phoneSession &&
    actor.sessionId === (side === "phone" ? row.phoneSession : c.sessionId) &&
    c.issuedAtMs <= row.createdAt && row.createdAt <= time && time < c.expiresAtMs;
}

async function verifyPhone(row: Intent, signature: string) {
  try {
    const key = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(row.publicKey, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const bytes = possessionInput(row.intentId, row.challenge.challengeHash, row);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
      new Uint8Array(Buffer.from(signature, "base64url")), new TextEncoder().encode(bytes));
  } catch { return false; }
}

// Unmounted. No default authority or persistence implementation.
export function delegationService<C>(protocol: PairingProtocol, authority: DelegationAuthority<C>,
  store: DelegationStore, now = Date.now) {
  return async (op: Operation, context: C, body: unknown) => {
    try {
      const parsed = scopeSchema.safeParse(await authority.session(context, op));
      if (!parsed.success) return denied;
      const actor = parsed.data;
      switch (op) {
        case "begin": {
          const input = beginSchema.safeParse(body);
          if (!input.success) return invalid;
          const { qrText, ...key } = input.data;
          const qr = await protocol.parsePairingQr(qrText);
          if (!qr) return denied;
          const { tenantId, userId } = actor;
          const challenge = await store.challenge({ tenantId, userId }, qr.challengeHash);
          if (!challenge) return denied;
          const origin = { tenantId, userId, sessionId: challenge.sessionId };
          const createdAt = now();
          if (origin.sessionId === actor.sessionId ||
              !await protocol.isPairingEligible(qrText, challenge, origin, createdAt)) return denied;
          const intentId = randomBytes(32).toString("hex");
          if (!await store.begin({ ...key, challenge, createdAt, intentId, phoneSession: actor.sessionId })) return denied;
          return ok({ intentId, expiresAtMs: challenge.expiresAtMs });
        }
        case "prove": {
          const input = proveSchema.safeParse(body);
          if (!input.success) return invalid;
          const { intentId, signature } = input.data;
          const row = await store.pending(actor, intentId);
          if (!row || row.intentId !== intentId || !matches(row, actor, "phone", now()) ||
              !await verifyPhone(row, signature) || !await store.prove(row)) return denied;
          return ok({ intentId, fingerprint: fingerprint(row.publicKey) });
        }
        case "review": {
          const input = reviewSchema.safeParse(body);
          if (!input.success) return invalid;
          const row = await store.review(actor, input.data.challengeHash);
          if (!row || row.challenge.challengeHash !== input.data.challengeHash ||
              !matches(row, actor, "owner", now())) return denied;
          return ok({ intentId: row.intentId, deviceId: row.deviceId, keyId: row.keyId,
            fingerprint: fingerprint(row.publicKey), expiresAtMs: row.challenge.expiresAtMs });
        }
        case "decide": {
          const input = decisionSchema.safeParse(body);
          if (!input.success) return invalid;
          const { intentId, decision } = input.data;
          const row = await store.reviewed(actor, intentId);
          if (!row || row.intentId !== intentId || !matches(row, actor, "owner", now()) ||
              fingerprint(row.publicKey) !== input.data.fingerprint) return denied;
          const purpose = ownerPurpose(row, decision);
          const proof = receiptSchema.safeParse(await authority.stepUp(context, purpose));
          if (!proof.success) return denied;
          const receipt = proof.data;
          const time = now();
          if (receipt.tenantId !== actor.tenantId || receipt.userId !== actor.userId ||
              receipt.sessionId !== actor.sessionId || receipt.purposeHash !== purpose ||
              !(row.createdAt <= row.reviewedAt && row.reviewedAt <= receipt.verifiedAt &&
                receipt.verifiedAt <= time && time < receipt.verifiedAt + lifetime &&
                time < row.challenge.expiresAtMs)) return denied;
          const validUntil = Math.min(receipt.verifiedAt + lifetime, row.challenge.expiresAtMs);
          const grant = decision === "APPROVE" ? { authorizedAt: time, validUntil } : null;
          if (!await store.decideOnce(row, receipt, decision, grant)) return denied;
          return grant ? ok({ decision, validUntil }) : ok({ decision });
        }
        default: return invalid;
      }
    } catch { return unavailable; }
  };
}
