import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { pairingAuthority } from "../../lib/device-credential-store";
import { authMiddleware, type AuthPayload } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { bindingSchema } from "../device-pairing/contract";
import { derivedId, enrollSchema, fresh, signatureSchema, uuidSchema, verifyStatement } from "../run/executor-contract";
import { callerEnabled, livePairedKey } from "./caller-identity";
import { generationCallerEnabled } from "./generation-caller";

// EK1-06: the lasting key of a phone (caller-identity.md, "The phone's lasting
// key"). It signs calls of the app without a fingerprint and nothing else. The
// paired key vouches for it once, so a stolen session alone enrolls nothing.

export const phoneDomain = "braavo.phone-installation";
export const phoneVersion = 1;

type Actor = { tenantId: string; userId: string };
const phoneSchema = z.strictObject({ ...enrollSchema.pick({ publicKey: true, issuedAtMs: true, signature: true }).shape,
  installationId: uuidSchema, keyId: uuidSchema,
  deviceId: bindingSchema.shape.deviceId, deviceKeyId: bindingSchema.shape.keyId, approval: signatureSchema });
type Enrollment = z.infer<typeof phoneSchema>;

// Derived from the tenant, the user and the key, as for computers (computerIdFor).
export const installationIdFor = (a: Actor, publicKey: string) =>
  derivedId([phoneDomain, phoneVersion, "id", a.tenantId, a.userId, publicKey]);

// Both keys sign this text. Tenant and user come from the server session, never the body.
export const phoneStatement = (a: Actor, b: Omit<Enrollment, "approval" | "signature">) =>
  JSON.stringify([phoneDomain, phoneVersion, "ES256", a.tenantId, a.userId, b.deviceId, b.deviceKeyId,
    b.installationId, b.keyId, b.publicKey, b.issuedAtMs]);

const audit = (tx: Prisma.TransactionClient, a: Actor, action: string, id: string, details: Record<string, string> = {}) =>
  tx.activityLog.create({ select: { id: true }, data: {
    tenantId: a.tenantId, actor: a.userId, action: "phone_installation." + action, resource: "phone_installation", resourceId: id, details } });

// Null for every reason to refuse. The key is bound to the login it was made
// in; an installation of the same login is replaced. Once only: the id follows
// from the key, and a revoked row keeps it.
export async function enrollPhone(auth: AuthPayload, body: unknown, now = Date.now()) {
  const authority = pairingAuthority();
  const pushSession = auth.pushSessionId;
  const parsed = phoneSchema.safeParse(body);
  if (!authority || !pushSession || !parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  const actor = { tenantId: auth.tenantId, userId: auth.userId };
  if (b.installationId !== installationIdFor(actor, b.publicKey)) return null;
  const text = phoneStatement(actor, b);
  if (!await verifyStatement(b.publicKey, b.signature, text)) return null;
  return authority(async tx => {
    const deviceKey = await livePairedKey(tx, actor, { deviceId: b.deviceId, keyId: b.deviceKeyId });
    if (!deviceKey || deviceKey === b.publicKey || !await verifyStatement(deviceKey, b.approval, text)) return null;
    const live = { ...actor, pushSession, revokedAt: null };
    const old = await tx.phoneInstallation.findFirst({ where: live, select: { installationId: true } });
    if (old) {
      await tx.phoneInstallation.updateMany({ where: { ...live, ...old }, data: { revokedAt: new Date() } });
      await audit(tx, actor, "revoked", old.installationId, { reason: "replaced" });
    }
    // The database checks the paired key again, under a lock.
    await tx.phoneInstallation.create({ select: { installationId: true }, data: { ...actor, pushSession, deviceKey,
      installationId: b.installationId, keyId: b.keyId, publicKey: b.publicKey } });
    await audit(tx, actor, "enrolled", b.installationId);
    return { installationId: b.installationId, keyId: b.keyId };
  }).catch((err: unknown) => {
    // Used before, a lost race, or the paired phone revoked in between.
    if ((err as { code?: string } | null)?.code === "P2002") return null;
    if (err instanceof Error && err.message.includes("invalid phone installation")) return null;
    throw err;
  });
}

// One's own, from any login. True also when it was revoked before.
export function revokePhone(actor: Actor, installationId: string): Promise<boolean> {
  const own = { tenantId: actor.tenantId, userId: actor.userId, installationId };
  return tenantTx(async tx => {
    const done = await tx.phoneInstallation.updateMany({ where: { ...own, revokedAt: null }, data: { revokedAt: new Date() } });
    if (done.count === 1) await audit(tx, actor, "revoked", installationId);
    return done.count === 1 || await tx.phoneInstallation.findFirst({ where: own, select: { installationId: true } }) !== null;
  });
}

// Per person and per operation: enrolling too often must not keep anybody from removing a key.
const limit = (operation: string) => rateLimit({ keyPrefix: "rl:phone-installations:" + operation, windowMs: 60_000, maxRequests: 20,
  identify: req => req.auth && req.auth.tenantId + ":" + req.auth.userId });
// The same answer for every reason, as for computers.
const refused = (res: Response) => res.status(409).json({ error: "refused" });

export const phoneInstallationsRouter = Router();
phoneInstallationsRouter.use(authMiddleware);
phoneInstallationsRouter.use((_req: Request, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "private, no-store");
  next(callerEnabled() || generationCallerEnabled() ? undefined : new AppError(404, "Not found"));
});

phoneInstallationsRouter.post("/", limit("enroll"), async (req, res, next) => {
  try {
    const out = await enrollPhone(req.auth!, req.body);
    if (out) res.status(201).json(out);
    else refused(res);
  } catch (err) { next(err); }
});

phoneInstallationsRouter.delete("/:installationId", limit("revoke"), async (req, res, next) => {
  try {
    const id = uuidSchema.safeParse(req.params.installationId);
    if (id.success && await revokePhone(req.auth!, id.data)) res.json({ status: "revoked" });
    else refused(res);
  } catch (err) { next(err); }
});
