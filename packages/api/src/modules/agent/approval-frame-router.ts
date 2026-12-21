import { Router, type Request, type RequestHandler } from "express";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { rateLimit } from "../../middleware/rateLimit";
import { currentTenantId } from "../../lib/tenant-context";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { capturePairingHandle, takePairingHandle } from "../device-pairing/handle";
import type { Scope } from "../device-pairing/contract";
import { redis } from "../../lib/redis";
import { readPairedReview } from "../../lib/paired-outbox";
import { grantClockIn } from "../approval/grant-clock";
import { pairedTaskSource } from "../approval/paired-approval";
import { redisFrameStore, type FrameRedis } from "./approval-frame-store";
import { approvalFrames, framesEnabled, type AssignmentProbe, type FrameDeps } from "./approval-frame";

export const frameBase = "/approval-frames/v1";

// Read-only tenant-role probe of the execution assignment named in the signed
// click. Mirrors the joins consume_computer_click repeats under lock at spend.
export async function liveAssignment(probe: AssignmentProbe): Promise<boolean> {
  const { enabled, current, scoped } = await import("../run/execution-assignment");
  if (!enabled()) return false;
  const attempt = new Date(probe.attemptMs);
  return scoped(probe.tenantId, async (tx) => {
    const revision = await current(tx, {
      tenantId: probe.tenantId,
      userId: probe.userId,
      runId: probe.runId,
      stepId: probe.stepId,
      attempt,
      sessionId: probe.sessionId,
      revision: probe.revision,
    });
    if (revision !== probe.revision) return false;
    const host = await tx.run.findFirst({
      where: {
        id: probe.runId,
        tenantId: probe.tenantId,
        ownerUserId: probe.userId,
        workspaceId: probe.companyId,
        pipelineId: probe.pipelineId,
        status: "RUNNING",
        completedAt: null,
      },
      select: { id: true },
    });
    if (host?.id !== probe.runId) return false;
    const row = await tx.executionAssignment.findFirst({
      where: {
        id: probe.assignmentId,
        tenantId: probe.tenantId,
        userId: probe.userId,
        runId: probe.runId,
        stepId: probe.stepId,
        attempt,
        sessionId: probe.sessionId,
        revision: BigInt(probe.revision),
        computerId: probe.computerId,
        connectionId: probe.connectionId,
        ended: false,
        sequence: { gt: 0n },
        expiresAt: { gt: await grantClockIn(tx) },
      },
      select: { id: true },
    });
    return row?.id === probe.assignmentId;
  });
}

// Lazy: the paired approval source is configured at boot only when its
// flags are on. Without it nothing is served.
let cached: FrameDeps | undefined;
function defaultDeps(): FrameDeps | null {
  const transaction = pairedTaskSource()?.transaction;
  if (!transaction) return null;
  cached ??= {
    transaction,
    store: redisFrameStore(redis as unknown as FrameRedis),
    readReview: readPairedReview,
    clock: grantClockIn,
    liveAssignment,
  };
  return cached;
}

async function bind(req: Request, side: "owner" | "phone"): Promise<Scope | null> {
  const secret = takePairingHandle(req);
  if (!secret || !req.auth || req.auth.tenantId !== currentTenantId()) return null;
  const verified = new WeakMap<Request, Scope>();
  if (!(await bindPairingRequest(verified, req, side, secret))) return null;
  const actor = verified.get(req);
  return actor && actor.tenantId === req.auth.tenantId && actor.userId === req.auth.userId ? actor : null;
}

// BIL-05. Mounted, but every route answers 404 unless APPROVAL_FRAMES and the
// paired phone decision flags are on and the paired source is configured.
// Uniform 404: never disclose which binding, session or assignment failed.
export function approvalFrameRouter(resolve: () => FrameDeps | null = defaultDeps) {
  const router = Router();
  const gate: RequestHandler = (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (!framesEnabled() || !resolve()) return void res.status(404).json({ error: "Not found" });
    next();
  };
  router.use(gate);
  router.use(capturePairingHandle);
  // Per account, after authentication (req.auth is set only by authMiddleware).
  const limit = rateLimit({
    keyPrefix: "rl:approval-frame",
    windowMs: 60_000,
    maxRequests: 60,
    identify: (req) => (req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : req.ip),
  });
  const denied = (res: Parameters<RequestHandler>[1]) => void res.status(404).json({ error: "Not found" });

  router.post("/deposit", authMiddleware, limit, requirePermission("approval:decide"), async (req, res) => {
    const deps = resolve();
    const owner = deps && req.is("application/json") ? await bind(req, "owner").catch(() => null) : null;
    const result =
      owner && deps
        ? await approvalFrames(deps)
            .deposit(owner, req.body)
            .catch(() => null)
        : null;
    if (!result) return denied(res);
    res.status(201).json(result);
  });

  router.post("/revoke", authMiddleware, limit, requirePermission("approval:decide"), async (req, res) => {
    const deps = resolve();
    const owner = deps && req.is("application/json") ? await bind(req, "owner").catch(() => null) : null;
    const result =
      owner && deps
        ? await approvalFrames(deps)
            .revoke(owner, req.body)
            .catch(() => null)
        : null;
    if (!result) return denied(res);
    res.json(result);
  });

  router.post("/:id/frame", authMiddleware, limit, requirePermission("approval:decide"), async (req, res) => {
    const deps = resolve();
    const empty =
      req.is("application/json") &&
      req.body &&
      typeof req.body === "object" &&
      !Array.isArray(req.body) &&
      Object.keys(req.body).length === 0;
    const phone = deps && empty ? await bind(req, "phone").catch(() => null) : null;
    const id = req.params.id;
    const result =
      phone && deps && typeof id === "string"
        ? await approvalFrames(deps)
            .read(phone, id)
            .catch(() => null)
        : null;
    if (!result) return denied(res);
    res.json(result);
  });
  return router;
}
