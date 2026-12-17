import { z } from "zod";

export const basePath = "/device-pairing/v1";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
export const scopeSchema = z.strictObject({ tenantId: id, userId: id, sessionId: id });
export const bindingSchema = z.strictObject({ deviceId: id, keyId: id });
export const empty = z.strictObject({});
export const revokeSchema = bindingSchema.extend({ confirmed: z.literal(true) });
export const enrollSchema = revokeSchema.extend({
  qrText: z.string().regex(/^BRAAVO-PAIR\|1\|[a-f0-9]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});

export type Scope = z.infer<typeof scopeSchema>;
export type Binding = z.infer<typeof bindingSchema>;

// The #585 digest binds the originating session server-side. Never take
// session identity from a scan. Sign UTF-8 after explicit user confirmation.
export function enrollmentInput(scope: Scope, digest: string, binding: Binding): string {
  return JSON.stringify(["braavo.device-pairing", 1, "ES256", scope.tenantId, scope.userId,
    digest, binding.deviceId, binding.keyId, true]);
}
