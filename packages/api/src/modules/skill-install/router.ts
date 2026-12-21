import { Router, type NextFunction, type Request, type Response } from "express";
import { prisma, tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { publicKeyB64, registryKey, signingConfigured } from "../skills-registry/signing";
import { currentRevocations } from "../skills-registry/skills.router";
import { digestOf } from "./contract";
import {
  consumeApproval,
  issueApproval,
  skillInstallEnabled,
  type Actor,
  type SkillInstallApprovalStore,
  type SkillInstallDeps,
} from "./service";

// BRA-483 ENT-03 install issuer, mounted at /api/v1/skill-install/v1.
//   POST /decisions  { operation, target, version, sha256, manifestHash, permissions }
//        → 201 { current, approval, revocations } | 409 refused
//   POST /consume    { id, decision, signedList } → 200 { consumed: true } | 409 refused
// 404 while SKILL_INSTALL_AUTHORITY is off and while no approval store is
// configured (the table is a pending shared-schema request). Tenant and user
// come only from the access token. Every refusal is the same 409.

let configured: SkillInstallApprovalStore | null = null;
/** Boot wiring for the durable store once its table exists; tests inject their own. */
export function setSkillInstallStore(store: SkillInstallApprovalStore | null): void {
  configured = store;
}

export function prismaSkillInstallDeps(store: SkillInstallApprovalStore): SkillInstallDeps {
  return {
    store,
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
            signature: v.signature,
            reviewedAt: v.reviewedAt,
            publisher: v.package.publisher,
          }
        : null;
    },
  };
}

const actorOf = (req: Request): Actor => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
const refused = (res: Response) => res.status(409).json({ error: "refused" });

export function skillInstallRouter(depsOf: () => SkillInstallDeps | null = () => (configured ? prismaSkillInstallDeps(configured) : null)) {
  const r = Router();
  type Handler = (req: Request, res: Response, deps: SkillInstallDeps) => Promise<unknown>;
  const wrap = (h: Handler) => (req: Request, res: Response, next: NextFunction) => {
    const deps = depsOf();
    if (!deps) return res.sendStatus(404);
    h(req, res, deps).catch(next);
  };
  r.use((_req, res, next) => (skillInstallEnabled() && depsOf() ? next() : res.sendStatus(404)));
  r.use(
    authMiddleware,
    (_req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      next();
    },
    rateLimit({
      keyPrefix: "rl:skill-install",
      windowMs: 60_000,
      maxRequests: 30,
      identify: (req) => req.auth?.userId ?? req.ip ?? "anonymous",
    }),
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
