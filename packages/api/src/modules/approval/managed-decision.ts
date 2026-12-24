/**
 * ENT-11: the organization's signed yes to one question of a coding agent on a managed computer. The command line
 * there makes the question and a one-time challenge; an administrator signs in and asks for the signature; only that
 * computer can use it, once. Behind MANAGED_AGENT_DECISIONS (OFF, 404). See docs/managed-agent-decisions.md.
 */
import { z } from "zod";
import { prisma } from "../../lib/db";
import { roleCan } from "../../lib/rbac";
import { AppError } from "../../middleware/error";
import { maySign, signCanonical } from "../skills-registry/signing";

export const managedDecisionsEnabled = () => process.env.MANAGED_AGENT_DECISIONS === "true";

/** Never signed for anything else: the registry key also signs manifests, catalogs, revocations, runs and packages. */
export const MANAGED_DECISION_KIND = "managed-agent-decision";

const question = z.strictObject({
  requestId: z.string().regex(/^ap_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  /** sha256 of the action as the administrator was shown it. The platform never sees the action itself. */
  actionHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** 32 random bytes of the asking computer, base64url. */
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export async function signManagedDecision(actor: { tenantId: string; userId: string }, body: unknown): Promise<{ signedDecision: string; signature: string }> {
  const parsed = question.safeParse(body);
  if (!parsed.success) throw new AppError(400, "Invalid managed decision request");
  if (!maySign()) throw new AppError(503, "Signing is not configured", undefined, "signing_unavailable");
  const { tenantId, userId } = actor;
  // The sign-in can be older than the last change of the role: ask the database.
  const user = await prisma.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
  if (!user || !roleCan(user.role, "approval:decide")) throw new AppError(403, "Insufficient permissions");
  const { requestId, actionHash, challenge } = parsed.data;
  const signed = signCanonical({
    version: 1, kind: MANAGED_DECISION_KIND, organization: tenantId, person: userId,
    requestId, actionHash, challenge, decision: "allow", issuedAt: new Date().toISOString(),
  });
  // Without its receipt the signature is not given out.
  await prisma.activityLog.create({
    data: { tenantId, actor: userId, action: "managed-agent.allow", resource: "managed-agent-request", resourceId: requestId, details: { actionHash } },
  });
  return { signedDecision: signed.text, signature: signed.signature };
}
