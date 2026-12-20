import type { Request, RequestHandler } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import type { artifactReview } from "../../lib/artifact-review";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { takePairingHandle } from "../device-pairing/handle";
import type { Scope } from "../device-pairing/contract";

export type ArtifactReviewContext = Parameters<typeof artifactReview>[2];
type Context = ArtifactReviewContext;

// Called inside the artifact review transaction, after the run row is locked.
// It must return only the complete cleared final draft for this exact run and
// origin session, serialize edits and abort on the same run lock and throw or
// return nothing when clearance is unavailable.
export type ClearedDraftProducer = (tx: Prisma.TransactionClient,
  run: Readonly<{ tenantId: string; userId: string; runId: string; sessionId: string }>) => Promise<unknown>;

const target = z.object({ approvalId: z.string().uuid() });

function account(req: Request, scope: Scope | undefined): scope is Scope {
  return !!scope && !!req.auth && scope.tenantId === currentTenantId() &&
    scope.tenantId === req.auth.tenantId && scope.userId === req.auth.userId;
}

// Request-local authority for the #638 handlers. The phone proves its live
// pairing session with the single-use handle. Origin session, device binding
// and run come only from the stored enrolled credential and the open review,
// never from the body. Every value is rechecked under the run lock by #638.
// Any failure leaves the request unbound, so the handler answers denied.
export interface ArtifactReviewTransport {
  verified: WeakMap<Request, Context>;
  owners: WeakMap<Request, Scope>;
  phone: RequestHandler;
  owner: RequestHandler;
}

export function artifactReviewTransport(
  transaction: AuthorityTransaction, producer: ClearedDraftProducer,
): ArtifactReviewTransport {
  const verified = new WeakMap<Request, Context>();
  const owners = new WeakMap<Request, Scope>();

  async function bind(req: Request, side: "phone" | "owner") {
    const secret = takePairingHandle(req);
    const request = target.safeParse(req.body);
    const scopes = new WeakMap<Request, Scope>();
    if (process.env.ARTIFACT_REVIEW !== "true" || !secret || !request.success ||
        !await bindPairingRequest(scopes, req, side, secret)) return null;
    const scope = scopes.get(req);
    return account(req, scope) ? { scope, approvalId: request.data.approvalId } : null;
  }

  const phone: RequestHandler = async (req, _res, next) => {
    verified.delete(req);
    try {
      const bound = await bind(req, "phone");
      if (bound) {
        const { scope: device, approvalId } = bound;
        const { tenantId, userId } = device;
        const context = await transaction(async tx => {
          const review = await tx.artifactReview.findFirst({
            where: { id: approvalId, tenantId, userId, closedAt: null }, select: { runId: true, refs: true },
          });
          const keys = await tx.deviceCredential.findMany({
            where: { tenantId, userId, phoneSession: device.sessionId, revokedAt: null,
              enrolledAt: { not: null }, delegationId: { not: null } },
            select: { sessionId: true, deviceId: true, keyId: true }, take: 2,
          });
          if (!review || keys.length !== 1 || keys[0].sessionId === device.sessionId) return null;
          const [{ sessionId, deviceId, keyId }] = keys;
          // The review must belong to this exact origin and phone before the
          // producer runs or the run is locked. #638 repeats the check.
          const refs = review.refs as { sessionRef?: unknown; phoneSessionRef?: unknown; deviceRef?: unknown } | null;
          if (typeof refs?.sessionRef !== "string" || typeof refs.phoneSessionRef !== "string" ||
              typeof refs.deviceRef !== "string" ||
              await tx.reviewSubject.count({ where: { tenantId, userId, OR: [
                { domain: "session", subject: sessionId, ref: refs.sessionRef },
                { domain: "session", subject: device.sessionId, ref: refs.phoneSessionRef },
                { domain: "device", subject: JSON.stringify([userId, deviceId, keyId]), ref: refs.deviceRef },
              ] } }) !== 3) return null;
          const run = Object.freeze({ tenantId, userId, runId: review.runId, sessionId });
          return {
            origin: { tenantId, userId, sessionId }, phone: { ...device },
            binding: { deviceId, keyId }, runId: review.runId,
            currentClearedDraft: (work: Prisma.TransactionClient) => producer(work, run),
          } satisfies Context;
        });
        if (context) verified.set(req, context);
      }
    } catch {
      verified.delete(req);
    }
    next();
  };

  const owner: RequestHandler = async (req, _res, next) => {
    owners.delete(req);
    try {
      const bound = await bind(req, "owner");
      if (bound) owners.set(req, bound.scope);
    } catch {
      owners.delete(req);
    }
    next();
  };

  return { verified, owners, phone, owner };
}
