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

// EK1-06: which app enrolled. Optional, because older clients do not say it; signed when present.
export const enrollSchema = z.strictObject({ computerId: uuid, keyId: id, publicKey: publicKeySchema,
  app: z.enum(["desktop", "cli"]).optional(), code: z.string().regex(/^[0-9]{8}$/).optional(), ...proof });
export const enrollCodeSchema = z.strictObject({ computerId: uuid, publicKey: publicKeySchema });
export const claimSchema = identitySchema.extend(proof);
export const reportSchema = identitySchema.extend({
  assignmentId: uuid, sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  event: z.enum(["running", "end"]), ...proof,
});
// MOB-05: the computer of a live assignment says that it goes to sleep, or that it is awake again.
// `v` is the version of this event alone; an unknown version is refused.
export const powerVersion = 1;
export const powerSchema = identitySchema.extend({
  v: z.literal(powerVersion), assignmentId: uuid, event: z.enum(["sleep", "wake"]), ...proof,
});
// Reserved result hash recorded only by the owner abandon path. An executor
// can never settle with it, so readback can tell an abandonment apart.
export const abandonedResultHash = createHash("sha256").update("braavo.execution-effect.abandoned.v1", "utf8").digest("hex");
/** In a step's output (`executor`): its effect was sent to the app, and nobody looked at what the app did with it. The desktop
 * says the same word to a program that asks it for a step. */
export const notChecked = { reaction: "not-checked" } as const;
export const settleSchema = identitySchema.extend({
  effectId: uuid, outcome: z.enum(["succeeded", "failed"]),
  resultHash: hex64.refine(h => h !== abandonedResultHash), ...proof,
});
// BIL-02: the answer to a look (docs/computer-look.md, section 10). Everything but the bytes is signed; the hash binds those.
const side = z.number().int().nonnegative().max(65_535);
export const seenSchema = identitySchema.extend({
  outcome: z.enum(["picture", "opened", "declined", "not_shown", "no_picture"]),
  width: side, height: side, pointsWidth: side, pointsHeight: side, hidden: side,
  pngSha256: z.union([hex64, z.literal("")]), pngBase64: z.string().min(1).max(Math.ceil((512 * 1024) / 3) * 4).optional(), ...proof,
});
export const abandonSchema = z.strictObject({ effectHash: hex64 });
// MOB-04 c: proof of possession for reading a dispatched effect while
// EXECUTION_GRANTS is on. Sent as query values, so issuedAtMs arrives as a
// decimal string.
export const fetchSchema = identitySchema.extend({
  issuedAtMs: z.string().regex(/^[1-9][0-9]{0,15}$/).transform(Number).pipe(ms), signature: signatureSchema,
});

// The computer id is derived from the tenant, the user and the public key,
// never chosen by the daemon. Two tenants can only collide on it by
// enrolling the same key, which needs possession of its private half, so a
// failed enrollment no longer reveals that a random id or someone else's
// key is enrolled elsewhere. UUID version 8, lowercase.
export const computerIdFor = (a: Actor, publicKey: string) =>
  derivedId([executorDomain, executorVersion, "computer-id", a.tenantId, a.userId, publicKey]);
export function derivedId(parts: ReadonlyArray<string | number>) {
  const h = createHash("sha256").update(JSON.stringify(parts), "utf8").digest();
  h[6] = (h[6] & 0x0f) | 0x80;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export type Actor = { tenantId: string; userId: string };
export type AttemptBinding = Actor & {
  runId: string; stepId: string; attempt: Date; sessionId: string; revision: number;
};
type Identity = z.infer<typeof identitySchema>;

// Canonical signing inputs. Values that the server already knows (tenant,
// user, attempt, effect hash) are taken from server state, never the body.
export const statement = {
  enroll: (a: Actor, b: { computerId: string; keyId: string; publicKey: string; issuedAtMs: number; app?: string }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "enroll", a.tenantId, a.userId,
      b.computerId, b.keyId, b.publicKey, b.issuedAtMs, ...(b.app === undefined ? [] : [b.app])]),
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
  power: (a: Actor, b: Identity & { v: number; assignmentId: string; event: string; issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "power", a.tenantId, a.userId,
      b.computerId, b.keyId, b.connectionId, b.v, b.assignmentId, b.event, b.issuedAtMs]),
  seen: (a: Actor, b: Identity & { assignmentId: string; outcome: string; width: number; height: number; pointsWidth: number;
    pointsHeight: number; hidden: number; pngSha256: string; issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "seen", a.tenantId, a.userId,
      b.computerId, b.keyId, b.connectionId, b.assignmentId, b.outcome, b.width, b.height, b.pointsWidth, b.pointsHeight,
      b.hidden, b.pngSha256, b.issuedAtMs]),
  // MOB-04 c: reading the dispatched effect of one assignment (and so
  // consuming its execution grant) is signed by the enrolled computer key for
  // the connection that signed the claim. Fresh and once-only (fetch-once.ts).
  fetch: (a: Actor, b: Identity & { assignmentId: string; issuedAtMs: number }) =>
    JSON.stringify([executorDomain, executorVersion, "ES256", "fetch", a.tenantId, a.userId,
      b.computerId, b.keyId, b.connectionId, b.assignmentId, b.issuedAtMs]),
};

// Platform dispatch proof (server to executor). Signed by the platform
// dispatch key, never by an executor or pairing key; separate domain. The
// executor verifies it with a public key pinned in its release build (by
// kid) before arming anything. `stepDigest` is sha256(canonical(step)) of
// the exact snapshot sent with it.
//
// Version 2 (BIL-02) names the phone grant the work was released under and how
// long the computer may still start it. Version 1 did neither, so a server
// front without the signing key could have added a grant to signed work; it is
// never signed any more and executors refuse it.
export const dispatchDomain = "braavo.executor-dispatch";
export const dispatchVersion = 2;
export const dispatchProofTtlMs = 60_000;
export type DispatchClaims = {
  kid: string; computerId: string; assignmentId: string; effectId: string; effectHash: string; runId: string;
  stepId: string; attempt: string; sessionId: string; stepDigest: string;
  grantApprovalId: string; startWithinMs: number; issuedAtMs: number; expiresAtMs: number;
};
export const dispatchStatement = (a: Actor, d: DispatchClaims) =>
  JSON.stringify([dispatchDomain, dispatchVersion, "ES256", d.kid, a.tenantId, a.userId, d.computerId, d.assignmentId,
    d.effectId, d.effectHash, d.runId, d.stepId, d.attempt, d.sessionId, d.stepDigest, d.grantApprovalId, d.startWithinMs,
    d.issuedAtMs, d.expiresAtMs]);
export const stepDigest = (step: StepSnapshot) =>
  createHash("sha256").update(canonical({ stepIndex: step.stepIndex, name: step.name, input: step.input }), "utf8").digest("hex");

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
