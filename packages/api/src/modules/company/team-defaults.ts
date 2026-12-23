import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { memberCompany } from "../../lib/company-scope";
import type { AgentAutonomy } from "@prisma/client";
import { holdTenant } from "../telegram/ownership";

const change = z.object({
  tenantId: z.string().min(1),
  revision: z.union([z.literal("initial"), z.string().uuid()]),
  floor: z.enum(["BALANCED", "SUPERVISED"]).nullable(),
}).strict();

export const teamDefaults: RequestHandler = async (req, res, next) => {
  try {
    if (process.env.TEAM_APPROVAL_DEFAULTS !== "true") throw new AppError(404, "Not found");
    const { tenantId, userId } = req.auth!;
    const companyId = z.string().min(1).parse(req.params.id);
    const where = { id: companyId, ...memberCompany(req.auth!) };
    res.set("Cache-Control", "no-store");
    if (req.method !== "PUT") {
      const current = await prisma.company.findFirst({
        where, select: { teamApprovalFloor: true, teamApprovalRevision: true },
      });
      if (!current) throw new AppError(404, "Company not found");
      res.json({ tenantId, companyId, floor: current.teamApprovalFloor, revision: current.teamApprovalRevision ?? "initial" });
      return;
    }
    const body = change.parse(req.body);
    if (body.tenantId !== tenantId) throw new AppError(404, "Company not found");
    const revision = randomUUID();
    await tenantTx(async tx => {
      // Bind both live roles to the actual write, including revocation. A
      // tombstone revision prevents an old "initial" request from reapplying.
      // Serialize with members.ts first, then take a fresh snapshot and
      // hold both live role rows until the audit and update commit together.
      // Tenant first, as in members.ts: the audit row below needs it.
      await holdTenant(tx, tenantId);
      const companies = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM companies WHERE tenant_id = ${tenantId} AND id = ${companyId} FOR UPDATE`;
      if (!companies.length) throw new AppError(404, "Company not found");
      const actors = await tx.$queryRaw<{ id: string }[]>`
        SELECT m.id FROM company_members m JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
        WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId} AND m.user_id = ${userId}
          AND m.role = 'OWNER' AND u.role IN ('OWNER', 'ADMIN') FOR SHARE OF m, u`;
      if (!actors.length) throw new AppError(403, "Insufficient permissions");
      const result = await tx.company.updateMany({
        where: {
          id: companyId, tenantId,
          teamApprovalRevision: body.revision === "initial" ? null : body.revision,
        },
        data: { teamApprovalFloor: body.floor, teamApprovalRevision: revision },
      });
      if (result.count !== 1) throw new AppError(409, "Reload team defaults");
      await tx.activityLog.create({ data: {
        tenantId, actor: userId, action: "company.team_defaults", resource: "company", resourceId: companyId,
        details: { floor: body.floor, revision },
      } });
    });
    res.json({ tenantId, companyId, floor: body.floor, revision });
  } catch (err) { next(err); }
};

export async function effectiveAutonomy(tenantId: string, companyId: string, agent: AgentAutonomy) {
  if (!tenantId || !companyId) throw new Error("Missing company");
  const company = await prisma.company.findFirstOrThrow({
    where: { tenantId, id: companyId }, select: { teamApprovalFloor: true },
  });
  const floor = company.teamApprovalFloor;
  if (floor === null || agent === "SUPERVISED") return agent;
  if (floor === "BALANCED" || floor === "SUPERVISED") return floor;
  throw new Error("Invalid team approval floor");
}
