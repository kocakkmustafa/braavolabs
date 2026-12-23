// BRA-455 BIL-02: which apps on their own computer a person lets one step of a pipeline ask for.
// It lives in the pipeline's `config`, which no client can write, under the id of the person
// who said it: not in the steps, which an import, a template, the text builder or another
// member writes. A scope of somebody else, or one copied along with a pipeline, is no scope.
//
// GET/PUT /pipelines/:id/computer-scope, for the person themself. Mounted inside the pipelines
// router; every route carries its own auth marker. Contract: executor-contract.md, "Proposed by an agent".
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { memberCompany } from "../../lib/company-scope";
import { tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";

const scopesKey = "computerScopes";
export const bundleId = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
export const computerScopeSchema = z.strictObject({
  apps: z.array(bundleId).min(1).max(20),
  // Only this window (its exact title); left out: any window of these apps.
  window: z.string().min(1).max(500).optional(),
  // Needed only by a person with more than one enrolled computer.
  computerId: z.string().uuid().optional(),
});
export type ComputerScope = z.infer<typeof computerScopeSchema>;

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const own = (value: unknown, key: string) => Object.hasOwn(object(value), key) ? object(value)[key] : undefined;

type StoredStep = { name?: unknown; order?: number; config?: unknown };
const ordered = (steps: unknown) => (Array.isArray(steps) ? steps as (StoredStep | null)[] : [])
  .map((s, idx) => ({ ...s, order: s?.order ?? idx })).sort((x, y) => x.order - y.order);
/** A name that two steps share names neither; a step that runs on the computer itself has no agent to ask. */
const canAsk = (steps: ReturnType<typeof ordered>, name: string) => {
  const [step, ...more] = steps.filter(s => s.name === name);
  return step !== undefined && more.length === 0 && own(step.config, "executionHost") !== "computer";
};

/** What this person allows the step at this place of the stored pipeline, or null. */
export function storedScope(pipeline: { steps: unknown; config: unknown }, userId: string, stepIndex: number, name: string): ComputerScope | null {
  const steps = ordered(pipeline.steps);
  if (steps[stepIndex]?.name !== name || !canAsk(steps, name)) return null;
  const parsed = computerScopeSchema.safeParse(own(own(own(pipeline.config, scopesKey), userId), name));
  return parsed.success ? parsed.data : null;
}

const body = z.strictObject({ step: z.string().min(1).max(500), scope: computerScopeSchema.nullable() });
export const computerScopeRouter = Router();
const off = () => process.env.COMPUTER_ACTIONS !== "true";

computerScopeRouter.get("/:id/computer-scope", authMiddleware, async (req, res, next) => {
  try {
    if (off()) throw new AppError(404, "Not found");
    const auth = req.auth!;
    const found = await tenantTx(tx => tx.pipeline.findFirst({ where: { id: req.params.id as string, company: memberCompany(auth) },
      select: { steps: true, config: true } }));
    if (!found) throw new AppError(404, "Pipeline not found");
    const steps = ordered(found.steps);
    // Their own computers, to name one when there are several.
    const computers = await tenantTx(tx => tx.executorCredential.findMany({ where: { tenantId: auth.tenantId, userId: auth.userId, revokedAt: null },
      select: { computerId: true, enrolledAt: true }, orderBy: { enrolledAt: "asc" }, take: 20 }));
    res.set("Cache-Control", "private, no-store");
    res.json({ computers, steps: steps.flatMap((s, idx) => typeof s.name === "string" && canAsk(steps, s.name)
      ? [{ step: s.name, scope: storedScope(found, auth.userId, idx, s.name) }] : []) });
  } catch (err) { next(err); }
});

computerScopeRouter.put("/:id/computer-scope", authMiddleware, async (req, res, next) => {
  try {
    if (off()) throw new AppError(404, "Not found");
    const { step, scope } = body.parse(req.body ?? {});
    const auth = req.auth!;
    const where = { id: req.params.id as string, company: memberCompany(auth) };
    await tenantTx(async tx => {
      const visible = await tx.pipeline.findFirst({ where, select: { id: true } });
      if (!visible) throw new AppError(404, "Pipeline not found");
      await tx.$queryRaw`SELECT p.id FROM pipelines p JOIN companies c ON c.id = p.company_id
        WHERE p.id = ${visible.id} AND c.tenant_id = ${auth.tenantId} FOR UPDATE OF p`;
      const found = await tx.pipeline.findFirst({ where, select: { steps: true, config: true } });
      if (!found) throw new AppError(404, "Pipeline not found");
      if (scope) {
        // Only who could approve an action can allow one to be asked for.
        const owner = await tx.user.findFirst({ where: { id: auth.userId, tenantId: auth.tenantId, emailVerifiedAt: { not: null },
          role: { in: ["ADMIN", "OWNER"] } }, select: { id: true } });
        if (!owner) throw new AppError(403, "Insufficient permissions");
        if (!canAsk(ordered(found.steps), step)) throw new AppError(409, "This pipeline has no single step of that name that an agent runs");
        if (scope.computerId && !await tx.executorCredential.findFirst({ where: { tenantId: auth.tenantId, userId: auth.userId,
          computerId: scope.computerId, revokedAt: null }, select: { computerId: true } })) throw new AppError(409, "This computer is not enrolled");
        // With several and none named, no action could ever be asked for (computer-proposal.ts).
        if (!scope.computerId && await tx.executorCredential.count({ where: { tenantId: auth.tenantId, userId: auth.userId, revokedAt: null } }) > 1)
          throw new AppError(409, "Choose one of your computers");
      }
      // Entries instead of assignment: a step may be called "__proto__".
      const mine = Object.entries(object(own(own(found.config, scopesKey), auth.userId))).filter(([name]) => name !== step);
      if (scope) mine.push([step, scope]);
      const all = Object.entries(object(own(found.config, scopesKey))).filter(([id]) => id !== auth.userId);
      if (mine.length) all.push([auth.userId, Object.fromEntries(mine)]);
      const { [scopesKey]: _before, ...config } = object(found.config);
      await tx.pipeline.update({ where, data: { config: { ...config, ...(all.length ? { [scopesKey]: Object.fromEntries(all) } : {}) } as Prisma.InputJsonObject } });
      await tx.activityLog.create({ data: { tenantId: auth.tenantId, actor: auth.userId, action: "pipeline.computer_scope.update",
        resource: "pipeline", resourceId: visible.id, details: { step, apps: scope?.apps ?? null, window: Boolean(scope?.window) } } });
    }, { isolationLevel: "ReadCommitted" });
    res.json({ step, scope });
  } catch (err) { next(err); }
});
