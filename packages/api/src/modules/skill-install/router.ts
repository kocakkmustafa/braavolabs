import express, { Router, type NextFunction, type Request, type Response } from "express";
import { prisma, tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { publicKeyB64, registryKey, servedSignature, signingConfigured } from "../skills-registry/signing";
import { currentRevocations } from "../skills-registry/skills.router";
import { digestOf } from "./contract";
import { prismaSkillInstallStore } from "./prisma-store";
import {
  consumeApproval,
  issueApproval,
  skillInstallEnabled,
  type Actor,
  type SkillInstallDeps,
} from "./service";

// BRA-483 ENT-03 install issuer, mounted at /api/v1/skill-install/v1.
//   POST /decisions  { operation, target, version, sha256, manifestHash, permissions }
//        → 201 { current, approval, revocations } | 409 refused
//   POST /consume    { id, decision, signedList } → 200 { consumed: true } | 409 refused
// 404 while SKILL_INSTALL_AUTHORITY is off; when it is on, approvals live in
// the database store (prisma-store.ts). Tenant and user come only from the
// access token. Every refusal is the same 409.

export function prismaSkillInstallDeps(): SkillInstallDeps {
  return {
    store: prismaSkillInstallStore,
    revocations: currentRevocations,
    publicKey: () => (signingConfigured() ? publicKeyB64(registryKey()) : null),
    readAuthority: (actor) =>
      tenantTx(async (tx) => {
        const user = await tx.user.findFirst({
          where: { id: actor.userId, tenantId: actor.tenantId },
          select: { id: true, tenantId: true, role: true, updatedAt: true },
        });
        return user ? { role: user.role, revision: digestOf([user.id, user.tenantId, user.role, user.updatedAt.toISOString()]) } : null;
      }),
    readVersion: async (name, version) => {
      const v = await prisma.skillVersion.findFirst({
        where: { version, package: { name } },
        select: {
          id: true,
          version: true,
          state: true,
          sha256: true,
          bundle: true,
          signedManifest: true,
          signature: true,
          reviewedAt: true,
          package: { select: { name: true, publisher: { select: { handle: true, status: true, verified: true, official: true } } } },
        },
      });
      return v
        ? {
            id: v.id,
            name: v.package.name,
            version: v.version,
            state: v.state,
            sha256: v.sha256,
            bundle: v.bundle,
            signedManifest: v.signedManifest,
            // After a key change: what the registry gives out for this version now.
            signature: servedSignature({ ...v, name: v.package.name }),
            reviewedAt: v.reviewedAt,
            publisher: v.package.publisher,
          }
        : null;
    },
  };
}

const limited = rateLimit({
  keyPrefix: "rl:skill-install",
  windowMs: 60_000,
  maxRequests: 30,
  identify: (req) => req.auth?.userId ?? req.ip ?? "anonymous",
});

/**
 * Body parser of POST /consume, mounted before the global one. The caller returns the signed revocation
 * list: up to 5000 entries with reasons of 300 characters, about 6 MB at worst, more than the global 1 MB.
 * Only a signed-in caller within the rate limit is read beyond that; with the switch off nothing is read
 * here at all. The proxy in front needs the same limit for this address (ENV/nginx/braavolabs.conf).
 */
export const CONSUME_BODY_LIMIT = "8mb";
export function consumeBodyParser() {
  const parse = express.json({ limit: CONSUME_BODY_LIMIT });
  return (req: Request, res: Response, next: NextFunction) => {
    // Mounted on the address of /consume: anything longer is another address.
    if (!skillInstallEnabled() || req.method !== "POST" || req.path !== "/") return next();
    void authMiddleware(req, res, (err?: unknown) => {
      if (err) return next(err);
      void limited(req, res, (stop?: unknown) => {
        if (stop) return next(stop);
        res.locals.skillInstallCounted = true; // the router does not count this call a second time
        parse(req, res, next);
      });
    });
  };
}

const actorOf = (req: Request): Actor => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
const refused = (res: Response) => res.status(409).json({ error: "refused" });

export function skillInstallRouter(depsOf: () => SkillInstallDeps = prismaSkillInstallDeps) {
  const r = Router();
  type Handler = (req: Request, res: Response, deps: SkillInstallDeps) => Promise<unknown>;
  const wrap = (h: Handler) => (req: Request, res: Response, next: NextFunction) => {
    h(req, res, depsOf()).catch(next);
  };
  r.use((_req, res, next) => (skillInstallEnabled() ? next() : res.sendStatus(404)));
  r.use(
    authMiddleware,
    (_req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      next();
    },
    (req, res, next) => void (res.locals.skillInstallCounted ? next() : limited(req, res, next)),
  );

  r.post(
    "/decisions",
    wrap(async (req, res, deps) => {
      const out = await issueApproval(deps, actorOf(req), req.body);
      return out ? res.status(201).json(out) : refused(res);
    }),
  );

  r.post(
    "/consume",
    wrap(async (req, res, deps) => ((await consumeApproval(deps, actorOf(req), req.body)) ? res.json({ consumed: true }) : refused(res))),
  );

  return r;
}
