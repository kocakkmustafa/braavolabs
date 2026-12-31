import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { pairingAuthority } from "../../lib/device-credential-store";
import { redis } from "../../lib/redis";
import { AppError } from "../../middleware/error";
import { canonical, fresh, signatureSchema, uuidSchema, verifyStatement } from "../run/executor-contract";
import { executorContractEnabled } from "../run/executor-dispatch";
import { hasCallerGrant } from "./caller-grants";
import { bindMediaAuthority } from "./media-access";

// EK1-06 verified caller identity. Design: caller-identity.md.
// The calling installation proves itself with a device-bound P-256 key that
// was enrolled earlier with proof of possession: a paired phone
// (device_credentials), a desktop/CLI executor (executor_credentials) or the
// lasting key of a phone (phone_installations, phone-installations.ts).

export const callerDomain = "braavo.caller";
export const callerVersion = 1;
export const callerHeader = "x-braavo-caller";
export const mediaGenerateOperation = "media.generate";
export const callerKinds = ["device", "executor", "phone"] as const;
export type CallerKind = (typeof callerKinds)[number];

const idPattern = /^[A-Za-z0-9_:-]{1,200}$/;
const msPattern = /^[1-9][0-9]{0,15}$/;
// Far longer than the 35 s freshness window, so modest clock skew between
// API instances cannot outlive the replay record.
const replayTtlMs = 600_000;
const storeTimeoutMs = 1_500;

export interface CallerClaim {
  kind: CallerKind;
  credentialId: string; // deviceId (device), computerId (executor) or installationId (phone)
  keyId: string;
  requestId: string; // lowercase UUID, once per request
  issuedAtMs: number;
  signature: string;
}

export const callerEnabled = () => process.env.MEDIA_CALLER_IDENTITY === "true";

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// The exact signed text. Tenant and user come from the server session, never
// the header. The operation and the canonical body hash bind the signature to
// this one request: a different prompt, model, voice or cost acknowledgement
// yields a different statement.
export function callerStatement(actor: { tenantId: string; userId: string }, operation: string,
  claim: Omit<CallerClaim, "signature">, bodyHash: string): string {
  return JSON.stringify([callerDomain, callerVersion, "ES256", operation, actor.tenantId, actor.userId,
    claim.kind, claim.credentialId, claim.keyId, claim.requestId, claim.issuedAtMs, bodyHash]);
}

// Header: 1.<kind>.<credentialId>.<keyId>.<requestId>.<issuedAtMs>.<signature>
// None of the fields may contain "."; anything else is refused, not repaired.
export function parseCallerHeader(value: unknown): CallerClaim | null {
  if (typeof value !== "string" || value.length > 700) return null;
  const parts = value.split(".");
  if (parts.length !== 7 || parts[0] !== String(callerVersion)) return null;
  const [, kind, credentialId, keyId, requestId, issued, signature] = parts;
  if (!(callerKinds as readonly string[]).includes(kind) || !idPattern.test(credentialId) || !idPattern.test(keyId) ||
      !uuidSchema.safeParse(requestId).success || !msPattern.test(issued) ||
      !signatureSchema.safeParse(signature).success) return null;
  if (kind !== "device" && !uuidSchema.safeParse(credentialId).success) return null;
  if (kind === "phone" && !uuidSchema.safeParse(keyId).success) return null;
  return { kind: kind as CallerKind, credentialId, keyId, requestId, issuedAtMs: Number(issued), signature };
}

// The user still has the enrollment eligibility: verified e-mail, ADMIN or OWNER.
const eligible = (a: { tenantId: string; userId: string }) =>
  ({ id: a.userId, tenantId: a.tenantId, emailVerifiedAt: { not: null }, role: { in: ["ADMIN" as const, "OWNER" as const] } });

// Public key of a paired phone of an eligible user: enrolled, unrevoked, and
// both pairing sessions it was enrolled under (owner and phone) still live, as
// for paired approvals. Only in a transaction of the pairing executor
// (aicos_pairing), the one role that can read pairing_sessions.
export async function livePairedKey(tx: Prisma.TransactionClient, actor: { tenantId: string; userId: string },
  device: { deviceId: string; keyId: string }): Promise<string | null> {
  const { tenantId, userId } = actor;
  if (!await tx.user.findFirst({ where: eligible(actor), select: { id: true } })) return null;
  const now = new Date();
  const row = await tx.deviceCredential.findFirst({
    where: { tenantId, userId, deviceId: device.deviceId, keyId: device.keyId,
      enrolledAt: { not: null, lte: now }, revokedAt: null },
    select: { publicKey: true, sessionId: true, phoneSession: true },
  });
  if (!row || row.sessionId === row.phoneSession) return null;
  const sessions = await tx.pairingSession.count({ where: {
    tenantId, userId, revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now },
    OR: [{ id: row.sessionId, side: "owner" }, { id: row.phoneSession, side: "phone" }],
  } });
  return sessions === 2 ? row.publicKey : null;
}

// Current public key of a live credential owned by exactly this tenant and
// user, or null. Prisma filters only (no raw SQL). Live means, for an eligible
// user:
// - device: livePairedKey; without the pairing executor there is none;
// - phone: unrevoked, used in the login it was enrolled in, and the paired key
//   that vouched for it unrevoked. No pairing session: it outlives them;
// - executor: unrevoked, and only while the executor contract is on, because
//   only then can its owner revoke it (revokeExecutor).
export async function liveCallerKey(actor: { tenantId: string; userId: string; pushSessionId?: string },
  claim: Pick<CallerClaim, "kind" | "credentialId" | "keyId">): Promise<string | null> {
  const { tenantId, userId } = actor;
  if (claim.kind === "executor" && !executorContractEnabled()) return null;
  if (claim.kind === "device") {
    const authority = pairingAuthority();
    return authority ? authority(tx => livePairedKey(tx, actor, { deviceId: claim.credentialId, keyId: claim.keyId })) : null;
  }
  if (!await prisma.user.findFirst({ where: eligible(actor), select: { id: true } })) return null;
  if (claim.kind === "phone") {
    if (!actor.pushSessionId) return null;
    const phone = await prisma.phoneInstallation.findFirst({
      where: { tenantId, userId, installationId: claim.credentialId, keyId: claim.keyId, pushSession: actor.pushSessionId, revokedAt: null,
        device: { tenantId, userId, enrolledAt: { not: null }, revokedAt: null } },
      select: { publicKey: true },
    });
    return phone?.publicKey ?? null;
  }
  const row = await prisma.executorCredential.findFirst({
    where: { tenantId, userId, computerId: claim.credentialId, keyId: claim.keyId, revokedAt: null },
    select: { publicKey: true },
  });
  return row?.publicKey ?? null;
}

export interface LivePhoneKey { installationId: string; keyId: string; publicKey: string; pushSession: string }

// ONY-15: the lasting keys that may take part in a sealed relay session, newest
// first. The caller is often the person's computer, so the login of the phone
// is looked up instead of being the caller's own: live means, for an eligible
// user, unrevoked, vouched for by an unrevoked paired key, and enrolled in a
// login that is still there. Signing out deletes that row. Read at every use,
// never cached (docs/relay-sealed-envelope.md, "Increment 4"). It opens nothing
// but a sealed session: every other right goes through liveCallerKey.
export async function livePhoneKeys(actor: { tenantId: string; userId: string }, take: number): Promise<LivePhoneKey[]> {
  const { tenantId, userId } = actor;
  if (!await prisma.user.findFirst({ where: eligible(actor), select: { id: true } })) return [];
  const logins = await prisma.pushSession.findMany({ where: { tenantId, userId, expiresAt: { gt: new Date() } }, select: { id: true } });
  if (!logins.length) return [];
  return prisma.phoneInstallation.findMany({
    where: { tenantId, userId, revokedAt: null, pushSession: { in: logins.map(l => l.id) },
      device: { tenantId, userId, enrolledAt: { not: null }, revokedAt: null } },
    select: { installationId: true, keyId: true, publicKey: true, pushSession: true },
    orderBy: [{ enrolledAt: "desc" }, { installationId: "asc" }],
    take,
  });
}

// Once-only per installation and request id inside the replay window. Fails
// closed: a store error, or no answer within 1.5 s (the shared client queues
// commands while offline), refuses the request.
async function firstUse(actor: { tenantId: string; userId: string }, claim: CallerClaim): Promise<boolean> {
  const key = "media:caller:" + sha256(JSON.stringify([callerDomain, actor.tenantId, actor.userId,
    claim.kind, claim.credentialId, claim.requestId]));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), storeTimeoutMs); });
  try {
    return (await Promise.race([redis.set(key, "1", "PX", replayTtlMs, "NX"), timeout])) === "OK";
  } finally {
    clearTimeout(timer);
  }
}

// The JSON parser turns "no body" into {}; the client signs what it sent.
function sentBody(req: Request): unknown {
  const { "transfer-encoding": chunked, "content-length": length } = req.headers;
  const nothingSent = chunked === undefined && Number(length ?? 0) === 0;
  return nothingSent && Object.keys(req.body ?? {}).length === 0 ? null : req.body ?? null;
}

export interface VerifiedCaller {
  tenantId: string;
  userId: string;
  pushSessionId?: string; // the login, for the second look at a phone's lasting key
  applicationId: string;
  operation: string;
  claim: CallerClaim;
}

export async function verifyCaller(req: Request, operation: string, now = Date.now()): Promise<VerifiedCaller | null> {
  const tenantId = req.auth?.tenantId;
  const userId = req.auth?.userId;
  if (!tenantId || !userId) return null;
  const claim = parseCallerHeader(req.headers?.[callerHeader]);
  if (!claim || !fresh(claim.issuedAtMs, now)) return null;
  // Another kind of body is not parsed, so its hash would say nothing about it.
  if (req.headers["content-type"] && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"])) return null;
  let bodyHash: string;
  try {
    bodyHash = sha256(canonical(sentBody(req)));
  } catch {
    return null;
  }
  const actor = { tenantId, userId, pushSessionId: req.auth?.pushSessionId };
  const publicKey = await liveCallerKey(actor, claim);
  if (!publicKey) return null;
  const { signature, ...signed } = claim;
  if (!await verifyStatement(publicKey, signature, callerStatement(actor, operation, signed, bodyHash))) return null;
  if (!await firstUse(actor, claim)) return null;
  return { ...actor, applicationId: claim.kind + ":" + claim.credentialId, operation, claim };
}

/** Rule 9: which installation was let through, and for what. Ids only, never the input, the header or the signature. */
export const recordCaller = (caller: VerifiedCaller, operation: string) =>
  prisma.activityLog.create({ select: { id: true }, data: {
    tenantId: caller.tenantId, actor: caller.userId, action: "caller.verified",
    resource: "caller", resourceId: caller.applicationId,
    details: { operation, requestId: caller.claim.requestId },
  } });

// Server model policy for a verified installation: exactly this target must be
// granted to it (caller-grants.ts), and the installation is checked again at use
// time, so a revocation of either between authentication and dispatch refuses.
export type CallerModelPolicy = (caller: VerifiedCaller,
  target: Readonly<{ provider: string; model: string; voice?: string }>) => Promise<boolean>;
export const defaultCallerModelPolicy: CallerModelPolicy = async (caller, target) =>
  await hasCallerGrant(caller, { operation: caller.operation, ...target }) && (await liveCallerKey(caller, caller.claim)) !== null;

// Express middleware for one model-access route. Without the flag nothing is
// bound and requireMediaAccess denies, exactly as before EK1-06.
export function requireVerifiedCaller(operation: string, policy: CallerModelPolicy = defaultCallerModelPolicy) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!callerEnabled()) return next();
      let caller: VerifiedCaller | null = null;
      try {
        caller = await verifyCaller(req, operation);
      } catch {
        caller = null; // never expose which check failed
      }
      if (!caller) throw new AppError(403, "Caller identity required", undefined, "CALLER_IDENTITY_REQUIRED");
      const verified = caller;
      // Rule 9: record which installation was let through (ids only, never
      // the input, header or signature).
      await prisma.activityLog.create({ select: { id: true }, data: {
        tenantId: verified.tenantId, actor: verified.userId, action: "media.caller.verified",
        resource: "media_caller", resourceId: verified.applicationId,
        details: { operation, requestId: verified.claim.requestId },
      } });
      bindMediaAuthority(req, {
        tenantId: verified.tenantId,
        userId: verified.userId,
        applicationId: verified.applicationId,
        allowsModel: async (applicationId, target) =>
          applicationId === verified.applicationId && await policy(verified, target) === true,
        // The masking boundary (unsafeTemplateText) stays in requireMediaAccess;
        // nothing here reads, logs or stores the input.
        allowsInput: async () => true,
      });
      next();
    } catch (err) {
      next(err);
    }
  };
}
