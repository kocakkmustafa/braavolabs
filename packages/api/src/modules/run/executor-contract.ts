import { createHash } from "node:crypto";
import { z } from "zod";

// BRA-428 G21 executor contract v1. Signed statements of a desktop or CLI
// daemon (the executor) are domain separated from device pairing
// ("braavo.device-pairing"), paired reviews (pipeline.step.review.v1) and
// decision receipts. A pairing key, review grant or phone decision can never
// verify here, and a statement for one operation never verifies as another.
export const executorDomain = "braavo.executor";
export const executorVersion = 1;
export const effectDomain = "braavo.execution-effect";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
// Lowercase canonical UUIDs only: the server verifies the exact signed text.
export const uuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const uuid = uuidSchema;
const ms = z.number().int().positive().max(8_640_000_000_000_000);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
// Uncompressed P-256 point, same encoding as device_credentials.
export const publicKeySchema = z.string().regex(/^04[0-9a-f]{128}$/);
// IEEE P1363 r||s, 64 bytes, base64url without padding.
export const signatureSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/);

export const identitySchema = z.strictObject({ computerId: uuid, keyId: id, connectionId: uuid });
const proof = { issuedAtMs: ms, signature: signatureSchema };

export const enrollSchema = z.strictObject({ computerId: uuid, keyId: id, publicKey: publicKeySchema, ...proof });
export const claimSchema = identitySchema.extend(proof);
export const reportSchema = identitySchema.extend({
  assignmentId: uuid, sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  event: z.enum(["running", "end"]), ...proof,
});
export const settleSchema = identitySchema.extend({
  effectId: uuid, outcome: z.enum(["succeeded", "failed"]), resultHash: hex64, ...proof,
});

export type Actor = { tenantId: string; userId: string };
export type AttemptBinding = Actor & {
  runId: string; stepId: string; attempt: Date; sessionId: string; revision: number;
};
type Identity = z.infer<typeof identitySchema>;

// Canonical signing inputs. Values that the server already knows (tenant,
// user, attempt, effect hash) are taken from server state, never the body.
export const statement = {
  enroll: (a: Actor, b: { computerId: string; keyId: string; publicKey: string; issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "enroll", a.tenantId, a.userId,
      b.computerId, b.keyId, b.publicKey, b.issuedAtMs]),
  claim: (a: AttemptBinding, b: Identity & { issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "claim", a.tenantId, a.userId,
      b.computerId, b.keyId, b.connectionId, a.runId, a.stepId, a.attempt.toISOString(),
      a.sessionId, a.revision, b.issuedAtMs]),
  report: (a: Actor, b: Identity & { assignmentId: string; sequence: number; event: string; issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "report", a.tenantId, a.userId,
      b.computerId, b.keyId, b.connectionId, b.assignmentId, b.sequence, b.event, b.issuedAtMs]),
  settle: (a: Actor, b: Identity & { assignmentId: string; effectId: string; effectHash: string;
    outcome: string; resultHash: string; issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "settle", a.tenantId, a.userId,
      b.computerId, b.keyId, b.connectionId, b.assignmentId, b.effectId, b.effectHash,
      b.outcome, b.resultHash, b.issuedAtMs]),
};

// Statements older than 30 s or more than 5 s ahead are rejected. Freshness
// is not replay protection: every operation is additionally once-only in
// the database (enroll by computer, claim by attempt, report by sequence,
// settle by effect).
export const freshness = { pastMs: 30_000, futureMs: 5_000 };
export function fresh(issuedAtMs: number, now: number) {
  return issuedAtMs >= now - freshness.pastMs && issuedAtMs <= now + freshness.futureMs;
}

export async function verifyStatement(publicKey: string, signature: string, input: string) {
  try {
    if (!publicKeySchema.safeParse(publicKey).success || !signatureSchema.safeParse(signature).success) return false;
    const key = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(publicKey, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
      new Uint8Array(Buffer.from(signature, "base64url")), new TextEncoder().encode(input));
  } catch {
    return false;
  }
}

// Deterministic JSON with sorted keys. Only JSON values reach this (Prisma Json).
// Throws on anything that is not plain JSON (Date, Decimal, bigint, NaN).
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite");
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean" && value !== null) {
      throw new Error("not JSON");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error("not JSON");
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// The hash is opaque to consumers: compare it, never recompute it.
// The exact effect is the server-side snapshot of the one running step
// attempt: identity, position, name and input. The executor never supplies
// it. A changed input, revision or attempt yields a different hash.
export type StepSnapshot = { stepIndex: number; name: string; input: unknown };
export function effectHash(a: AttemptBinding, step: StepSnapshot) {
  return sha256(JSON.stringify([effectDomain, executorVersion, a.tenantId, a.userId, a.runId, a.stepId,
    a.attempt.toISOString(), a.sessionId, a.revision, step.stepIndex, step.name, sha256(canonical(step.input))]));
}
