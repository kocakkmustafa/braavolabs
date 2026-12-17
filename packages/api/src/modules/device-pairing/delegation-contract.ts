import { createHash } from "node:crypto";
import { z } from "zod";
import { bindingSchema, enrollSchema } from "./contract";

export const delegationPath = "/device-pairing/v1/delegation";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const intent = z.strictObject({ intentId: digest });
export const beginSchema = bindingSchema.extend({
  qrText: enrollSchema.shape.qrText,
  publicKey: z.string().regex(/^04[a-f0-9]{128}$/),
});
export const proveSchema = intent.extend({ signature: enrollSchema.shape.signature });
export const reviewSchema = z.strictObject({ challengeHash: digest });
export const decisionSchema = intent.extend({
  fingerprint: digest,
  decision: z.enum(["APPROVE", "DENY"]),
});

export function fingerprint(publicKey: string) {
  return createHash("sha256").update(Buffer.from(beginSchema.shape.publicKey.parse(publicKey), "hex")).digest("hex");
}

// intentId is a fresh 256-bit server nonce bound immutably to both live
// sessions. No session identifiers need to cross the wire.
export function possessionInput(intentId: string, challengeHash: string, phone: Omit<z.infer<typeof beginSchema>, "qrText">) {
  return JSON.stringify(["braavo.device-possession", 1, "ES256", intentId, challengeHash,
    phone.deviceId, phone.keyId, fingerprint(phone.publicKey)]);
}
