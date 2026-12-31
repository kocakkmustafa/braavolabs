import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { IMAGE_PRICES } from "../../lib/mediaPricing";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { relaySealedEnvelopeEnabled } from "../relay/sealed";
import { holdTenant } from "../telegram/ownership";
import { unsafeTemplateText } from "../templates/micro-app-manifest";
import { recordCaller, verifyCaller } from "./caller-identity";
import { generationCallerEnabled } from "./generation-caller";

// EK1-06: which model, provider and voice one of a person's own installations
// may use (caller-identity.md, "Grants"). No row, no access: there is no
// wildcard and no default. A trigger in the database checks again that the
// installation is a live one of this person, and makes a revocation final.

export interface GrantHolder { tenantId: string; userId: string; applicationId: string; claim: { keyId: string } }
export interface GrantTarget { operation: string; provider: string; model: string; voice?: string }

const maxLive = 200;
const enabled = () => process.env.MEDIA_CALLER_IDENTITY === "true";

export async function hasCallerGrant(holder: GrantHolder, target: GrantTarget): Promise<boolean> {
  const { tenantId, userId, applicationId } = holder;
  const { operation, provider, model, voice } = target;
  const grant = await prisma.callerModelGrant.findFirst({
    where: { tenantId, userId, applicationId, operation, provider, model, voice: voice ?? null, revokedAt: null },
    select: { grantedAt: true },
  });
  if (!grant || !applicationId.startsWith(phone)) return grant !== null;
  // A phone chooses its own device id, so another key could take over the id of
  // an earlier one: the grant counts only for the one key that had it then.
  const keys = await prisma.deviceCredential.findMany(liveKeys(holder, applicationId));
  return keys.length === 1 && keys[0].keyId === holder.claim.keyId && keys[0].enrolledAt! <= grant.grantedAt;
}

const phone = "device:";
// The lasting key of a phone. Its id follows from the key, so no other key can take it over.
const installation = "phone:";
const liveKeys = (a: { tenantId: string; userId: string }, applicationId: string) =>
  ({
    where: { tenantId: a.tenantId, userId: a.userId, deviceId: applicationId.slice(phone.length), enrolledAt: { not: null }, revokedAt: null },
    select: { keyId: true, enrolledAt: true }, take: 2,
  }) satisfies Prisma.DeviceCredentialFindManyArgs;

// The target exactly as POST /media/generate names it, so that a grant that
// can never match is refused instead of stored.
const voice = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)
  .refine(v => v !== "." && v !== ".." && !unsafeTemplateText(v), { message: "not a voice" });
const base = {
  applicationId: z.string().regex(/^(device:[A-Za-z0-9_:-]{1,200}|(executor|phone):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/),
  operation: z.literal("media.generate"),
};
const grantSchema = z.discriminatedUnion("provider", [
  z.strictObject({ ...base, provider: z.literal("FAL"), model: z.enum(Object.keys(IMAGE_PRICES) as [string, ...string[]]) }),
  z.strictObject({ ...base, provider: z.literal("ELEVENLABS"), model: z.string().regex(/^[a-z0-9_]{1,48}$/), voice }),
  // Google has no model of its own: the route uses the voice as the model.
  z.strictObject({ ...base, provider: z.literal("GOOGLE_TTS"), model: voice, voice }),
]).refine(g => g.provider !== "GOOGLE_TTS" || g.model === g.voice, { message: "model and voice must be the same", path: ["model"] });

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };

// Same eligibility as enrolling the installation. Locked for the transaction, so a demotion waits or wins.
async function manager(tx: Tx, a: Actor) {
  const [row] = await tx.$queryRaw<{ role: string }[]>`
    SELECT role::text AS role FROM users WHERE id = ${a.userId} AND tenant_id = ${a.tenantId}
      AND email_verified_at IS NOT NULL AND role IN ('ADMIN','OWNER') FOR SHARE`;
  if (!row) throw new AppError(403, "Not allowed");
  return row;
}
const audit = (tx: Tx, a: Actor, action: string, id: string, g: Record<string, string | null>) =>
  tx.activityLog.create({ select: { id: true }, data: {
    tenantId: a.tenantId, actor: a.userId, action: "caller_grant." + action, resource: "caller_model_grant", resourceId: id, details: g } });
// Grants of installations that were revoked meanwhile open nothing; they must not fill the limit either.
async function revokeDead(tx: Tx, a: Actor): Promise<boolean> {
  const mine = { tenantId: a.tenantId, userId: a.userId };
  const grants = await tx.callerModelGrant.findMany({ where: { ...mine, revokedAt: null }, select: { id: true, applicationId: true } });
  const executors = await tx.executorCredential.findMany({ where: { ...mine, revokedAt: null }, select: { computerId: true } });
  const phones = await tx.deviceCredential.findMany({ where: { ...mine, enrolledAt: { not: null }, revokedAt: null }, select: { deviceId: true } });
  const lasting = await tx.phoneInstallation.findMany({ where: { ...mine, revokedAt: null }, select: { installationId: true } });
  const live = new Set([...executors.map(e => "executor:" + e.computerId), ...phones.map(p => phone + p.deviceId),
    ...lasting.map(p => installation + p.installationId)]);
  const dead = grants.filter(g => !live.has(g.applicationId));
  if (!dead.length) return false;
  await tx.callerModelGrant.updateMany({ where: { ...mine, id: { in: dead.map(g => g.id) }, revokedAt: null },
    data: { revokedAt: new Date(), revokedBy: a.userId } });
  await tx.activityLog.createMany({ data: dead.map(g => ({
    tenantId: a.tenantId, actor: a.userId, action: "caller_grant.revoked", resource: "caller_model_grant", resourceId: g.id,
    details: { applicationId: g.applicationId, reason: "installation revoked" } })) });
  return true;
}
const fields = { id: true, userId: true, applicationId: true, operation: true, provider: true, model: true, voice: true, grantedAt: true } as const;

export const callerGrantsRouter = Router();
callerGrantsRouter.use(authMiddleware);
// Every switch that lets an installation be made also lists one's own (a lost phone is removed by its id). With only the
// proof on the other routes the grants can be read and taken back too, but none is given: nothing would use it. That
// is said with a 409, because the apps read a 404 to a change as "this grant or installation is gone".
callerGrantsRouter.use((req, _res, next) => {
  if (enabled()) return next();
  if (generationCallerEnabled()) return next(req.method === "POST" ? new AppError(409, "Grants are not in use", undefined, "CALLER_GRANTS_OFF") : undefined);
  const mayList = relaySealedEnvelopeEnabled() && req.method === "GET" && /^\/installations\/?$/.test(req.path);
  next(mayList ? undefined : new AppError(404, "Not found"));
});
callerGrantsRouter.use(rateLimit({ keyPrefix: "rl:caller-grants", windowMs: 60_000, maxRequests: 60 }));

// A change needs the proof of one of the person's own apps, for exactly this request; which app it is about does not
// matter. No exception for a browser: the website changes no grants. Without any app that can sign, removing the
// installation itself ends all its grants.
async function appProof(req: Request, _res: Response, next: NextFunction) {
  try {
    const { tenantId, userId } = req.auth!;
    // Who may change no grant at all is told that first: an app would not help.
    await tenantTx(tx => manager(tx, { tenantId, userId }));
    const operation = req.method + " " + req.originalUrl.replace(/^\/api\/v1(?=\/)/, "");
    const caller = await verifyCaller(req, operation).catch(() => null); // never say which check failed
    if (!caller) throw new AppError(403, "Caller identity required", undefined, "CALLER_IDENTITY_REQUIRED");
    await recordCaller(caller, `${req.method} /media/caller-grants${req.method === "DELETE" ? "/:id" : ""}`);
    next();
  } catch (err) { next(err); }
}

// The person's own live grants; the workspace owner sees everybody's.
callerGrantsRouter.get("/", async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const grants = await tenantTx(async tx => {
      const { role } = await manager(tx, { tenantId, userId });
      return tx.callerModelGrant.findMany({
        where: { tenantId, revokedAt: null, ...(role === "OWNER" ? {} : { userId }) },
        select: fields, orderBy: [{ grantedAt: "desc" }, { id: "asc" }], take: 1000,
      });
    });
    res.set("Cache-Control", "private, no-store").json({ grants });
  } catch (err) { next(err); }
});

// What a grant can be given to: the person's own live installations.
callerGrantsRouter.get("/installations", async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const mine = { tenantId, userId, revokedAt: null };
    const [computers, phones, lasting] = await tenantTx(async tx => {
      await manager(tx, { tenantId, userId });
      return [
        await tx.executorCredential.findMany({ where: mine, orderBy: { enrolledAt: "desc" }, take: 200,
          select: { computerId: true, app: true, name: true, enrolledAt: true } }),
        await tx.deviceCredential.findMany({ where: { ...mine, enrolledAt: { not: null } }, orderBy: { enrolledAt: "desc" }, take: 200,
          select: { deviceId: true, enrolledAt: true } }),
        await tx.phoneInstallation.findMany({ where: mine, orderBy: { enrolledAt: "desc" }, take: 200,
          select: { installationId: true, enrolledAt: true } }),
      ] as const;
    });
    res.set("Cache-Control", "private, no-store").json({ installations: [
      ...computers.map(c => ({ applicationId: "executor:" + c.computerId, app: c.app, name: c.name, enrolledAt: c.enrolledAt })),
      // Two live keys with one id can hold no grant (hasCallerGrant), so such an id is not offered.
      ...phones.filter(p => phones.filter(q => q.deviceId === p.deviceId).length === 1)
        .map(p => ({ applicationId: phone + p.deviceId, app: "phone", name: null, enrolledAt: p.enrolledAt })),
      ...lasting.map(p => ({ applicationId: installation + p.installationId, app: "phone", name: null, enrolledAt: p.enrolledAt })),
    ] });
  } catch (err) { next(err); }
});

// Only for an installation of one's own.
callerGrantsRouter.post("/", appProof, async (req, res, next) => {
  try {
    const g = grantSchema.parse(req.body);
    const actor = { tenantId: req.auth!.tenantId, userId: req.auth!.userId };
    const target = { applicationId: g.applicationId, operation: g.operation, provider: g.provider, model: g.model, voice: "voice" in g ? g.voice : null };
    const grant = await tenantTx(async tx => {
      // The workspace first, as an account closure does: the rows below refer to it.
      await holdTenant(tx, actor.tenantId);
      // One writer per person, so that two requests cannot both take the last place. Enrolling a phone
      // holds the same row FOR SHARE: a second key with this device id is seen here, or starts later.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${actor.userId} AND tenant_id = ${actor.tenantId} FOR NO KEY UPDATE`;
      await manager(tx, actor);
      if (await tx.callerModelGrant.count({ where: { ...actor, revokedAt: null } }) >= maxLive && !await revokeDead(tx, actor)) {
        throw new AppError(409, "Too many grants", undefined, "CALLER_GRANT_LIMIT");
      }
      if (g.applicationId.startsWith(phone) && (await tx.deviceCredential.findMany(liveKeys(actor, g.applicationId))).length !== 1) {
        throw new AppError(404, "Installation not found");
      }
      const row = await tx.callerModelGrant.create({ data: { ...actor, ...target, grantedBy: actor.userId }, select: fields });
      await audit(tx, actor, "created", row.id, target);
      return row;
    }).catch((err: unknown) => {
      if ((err as { code?: string } | null)?.code === "P2002") throw new AppError(409, "Already granted", undefined, "CALLER_GRANT_EXISTS");
      // Unknown, revoked and somebody else's installation look the same.
      if (err instanceof Error && err.message.includes("invalid caller grant")) throw new AppError(404, "Installation not found");
      throw err;
    });
    res.status(201).json(grant);
  } catch (err) { next(err); }
});

callerGrantsRouter.delete("/:id", appProof, async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) throw new AppError(404, "Grant not found");
    const actor = { tenantId: req.auth!.tenantId, userId: req.auth!.userId };
    await tenantTx(async tx => {
      await holdTenant(tx, actor.tenantId);
      const { role } = await manager(tx, actor);
      const where = { id: id.data, tenantId: actor.tenantId, revokedAt: null, ...(role === "OWNER" ? {} : { userId: actor.userId }) };
      const row = await tx.callerModelGrant.findFirst({ where, select: fields });
      const done = row ? await tx.callerModelGrant.updateMany({ where, data: { revokedAt: new Date(), revokedBy: actor.userId } }) : { count: 0 };
      if (!row || done.count !== 1) throw new AppError(404, "Grant not found");
      await audit(tx, actor, "revoked", row.id, {
        applicationId: row.applicationId, operation: row.operation, provider: row.provider, model: row.model, voice: row.voice });
    });
    res.status(204).end();
  } catch (err) { next(err); }
});
