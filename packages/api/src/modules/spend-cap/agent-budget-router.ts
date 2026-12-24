// AJS-03 b: the authorized setter of the optional agent monthly budget
// (agents.monthly_budget_usd, schema batch #777). Mounted at /api/v1/agents.
//
// PATCH /agents/:id/budget — ADMIN+ (billing:budget, the same bar as the
// company, tenant and project budgets), caller must be a member of the agent's
// company. Value validated like the company budget (0 to 1,000,000, cents;
// 0 = paid calls OFF for this agent; null clears). The column and an
// `agent.budget.update` activity row are written in ONE transaction; the spend
// store enforces a stored agent budget only when it equals the latest such
// record (scope-limits.ts), so any other writer of the column fails closed.
// With the optional `expectedMonthlyBudgetUsd` (number, or null = no limit) the
// write happens only while the stored limit still equals it, else 409
// BUDGET_CHANGED with the current limit.
//
// GET /agents/:id/budget (KOD-04) — any member of the agent's company: the
// authorized limit and the agent's whole spend of the month, beside the company
// and tenant lines. A stored limit its setter does not back is
// `limitReadable: false`. Writing stays behind billing:budget.
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { prisma, tenantTx } from "../../lib/db";
import { memberCompany } from "../../lib/company-scope";
import { budgetLedger } from "../company/budget-ledger";
import { AppError } from "../../middleware/error";
import { AGENT_BUDGET_ACTION, BUDGET_KEY, agentStoredBudget, assertExpectedBudget, expectedBudget, parseBudget } from "./scope-limits";

export const agentBudgetRouter = Router();
agentBudgetRouter.use(authMiddleware);

const agentBudgetSchema = z
  .object({
    monthlyBudgetUsd: z.unknown().refine((v) => v !== undefined, "monthlyBudgetUsd is required"),
    expectedMonthlyBudgetUsd: z.unknown().optional(),
  })
  .strict();

agentBudgetRouter.get("/:id/budget", async (req, res, next) => {
  try {
    const auth = req.auth!;
    const agent = await prisma.agent.findFirst({
      where: { id: req.params.id, company: memberCompany(auth) }, select: { id: true, companyId: true },
    });
    const ledger = agent && await budgetLedger({ tenantId: auth.tenantId, companyId: agent.companyId, agentId: agent.id });
    if (!agent || !ledger?.agent) throw new AppError(404, "Agent not found");
    res.json({ agentId: agent.id, companyId: agent.companyId, ledger });
  } catch (err) {
    next(err);
  }
});

agentBudgetRouter.patch("/:id/budget", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const body = agentBudgetSchema.parse(req.body ?? {});
    const value = parseBudget(body.monthlyBudgetUsd);
    if (value === false) throw new AppError(400, "monthlyBudgetUsd must be null or a number between 0 and 1000000 with at most 2 decimals");
    const expected = expectedBudget(req.body);
    const auth = req.auth!;
    const column = value === null ? null : new Prisma.Decimal(value.toFixed(2));
    // Same optimistic pattern as the project budget: READ COMMITTED, retry on a concurrent write.
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await tenantTx(async (tx) => {
        const existing = await tx.agent.findFirst({
          where: { id: req.params.id, company: memberCompany(auth) },
          select: { id: true, updatedAt: true, monthlyBudgetUsd: true },
        });
        if (!existing) throw new AppError(404, "Agent not found");
        assertExpectedBudget(agentStoredBudget(existing.monthlyBudgetUsd), expected);
        const result = await tx.agent.updateMany({
          where: { id: existing.id, updatedAt: existing.updatedAt, company: memberCompany(auth) },
          data: { monthlyBudgetUsd: column },
        });
        if (result.count !== 1) return false;
        await tx.activityLog.create({
          data: {
            tenantId: auth.tenantId,
            actor: auth.userId,
            action: AGENT_BUDGET_ACTION,
            resource: "agent",
            resourceId: existing.id,
            details: { [BUDGET_KEY]: value },
          },
        });
        return true;
      });
      if (!saved) continue;
      res.json({ success: true, monthlyBudgetUsd: value });
      return;
    }
    throw new AppError(409, "Agent was modified concurrently; retry");
  } catch (err) {
    next(err);
  }
});
