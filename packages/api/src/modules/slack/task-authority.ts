import type { Prisma } from "@prisma/client";
import type { Request } from "express";
import type Redis from "ioredis";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { roleCan } from "../../lib/rbac";
import { currentTenantId } from "../../lib/tenant-context";
import { installationContext, open, scopes, type Settings } from "./provider";

const id = z.string().min(1).max(255).regex(/^\S+$/);
const original = z.object({
  taskId: id, tenantId: id, companyId: id, ownerId: id,
  grantId: id, workspaceId: z.string().regex(/^T[A-Z0-9]+$/),
  channel: z.string().regex(/^[CDG][A-Z0-9]+$/),
  threadTs: z.string().regex(/^\d+\.\d{6}$/),
  revoked: z.literal(false),
});

// Server wiring only. Read the unique original Slack dispatch and its current
// revocation state in this transaction. Neither an event receipt, a paired
// pipeline run nor CLI trigger state establishes who owned a Slack task.
// No production source exists yet. Do not mount a route or enable replies.
type TaskSource = (tx: Prisma.TransactionClient, tenantId: string, taskId: string) => Promise<unknown>;

/** Metadata snapshot only. Never cache or treat as approval to send. */
export function slackTaskLookup(
  { app, key }: Pick<Settings, "app" | "key">,
  cache: Pick<Redis, "get">,
  source?: TaskSource,
) {
  return async (req: Pick<Request, "auth">, taskId: string) => {
    const tenantId = currentTenantId();
    const userId = req.auth?.userId;
    if (!source || !tenantId || !userId || req.auth?.tenantId !== tenantId ||
        !id.safeParse(taskId).success || !id.safeParse(app).success) return null;
    try {
      return await tenantTx(async tx => {
        const parsed = original.safeParse(await source(tx, tenantId, taskId));
        if (!parsed.success) return null;
        const task = parsed.data;
        if (task.taskId !== taskId || task.tenantId !== tenantId || task.ownerId !== userId) return null;
        const { companyId, workspaceId, grantId, channel, threadTs } = task;
        const owner = await tx.user.findFirst({
          where: { tenantId, id: userId }, select: { role: true },
        });
        if (!owner || !roleCan(owner.role, "integration:credentials-manage")) return null;
        const company = await tx.company.findFirst({
          where: { tenantId, id: companyId, status: "ACTIVE" }, select: { id: true },
        });
        if (!company || !await tx.companyMember.findFirst({
          where: { tenantId, companyId, userId }, select: { id: true },
        })) return null;
        const grant = await tx.slackInstallation.findUnique({ where: { tenantId } });
        if (!grant || grant.revoking !== false || grant.id !== grantId ||
            grant.tenantId !== tenantId || grant.teamId !== workspaceId || grant.appId !== app ||
            grant.scopes.length !== scopes.length || !scopes.every(s => grant.scopes.includes(s)) ||
            await cache.get("slack:revoked:" + workspaceId) !== null) return null;
        if (!open(key, installationContext(app, tenantId, workspaceId), grant.sealed).trim()) return null;
        return { taskId, tenantId, userId, companyId, workspaceId, grantId, channel, threadTs };
      }, { isolationLevel: "RepeatableRead" });
    } catch {
      return null;
    }
  };
}
