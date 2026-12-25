// BRA-455 BIL-02: which apps on their own computer a person lets one step of a pipeline ask for.
// It lives in the pipeline's `config`, which no client can write, under the id of the person
// who said it: not in the steps, which an import, a template, the text builder or another
// member writes. A scope of somebody else, or one copied along with a pipeline, is no scope.
//
// GET/PUT /pipelines/:id/computer-scope, for the person themself. Mounted inside the pipelines
// router; every route carries its own auth marker. Contract: executor-contract.md, "Proposed by an agent".
import { createHash } from "node:crypto";
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { memberCompany } from "../../lib/company-scope";
import { tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { scopesKey } from "../pipeline/public-pipeline";
import { bindSchedule } from "../pipeline/schedule-session";
import { stepAgent } from "../pipeline/step-agent";
import { canonicalJson } from "../skills-registry/signing";
import { assertSeatToLendComputer } from "../team-seats/gate";

export const bundleId = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
export const computerScopeSchema = z.strictObject({
  apps: z.array(bundleId).min(1).max(20),
  // Only this window (its exact title); left out: any window of these apps.
  window: z.string().min(1).max(500).optional(),
  // Needed only by a person with more than one enrolled computer.
  computerId: z.string().uuid().optional(),
  // The agent may also be shown the window of these apps (docs/computer-look.md).
  look: z.literal(true).optional(),
});
export const computerLookEnabled = () => process.env.COMPUTER_LOOK === "true";
export type ComputerScope = z.infer<typeof computerScopeSchema>;
/** Does the scope still allow this app, window and computer, as they were asked for? */
export const covers = (scope: ComputerScope, asked: { app: string; window: string | null; computerId: string | null }) =>
  scope.apps.includes(asked.app) && (scope.window === undefined || scope.window === asked.window) &&
    (scope.computerId === undefined || scope.computerId === asked.computerId);
// As it is stored: with the digest of the step the person allowed.
const storedSchema = computerScopeSchema.extend({ definition: z.string().optional() });

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const own = (value: unknown, key: string) => Object.hasOwn(object(value), key) ? object(value)[key] : undefined;

type StoredStep = { name?: unknown; agentRole?: unknown; order?: number; config?: unknown; parallel?: unknown; readMemoryKeys?: unknown;
  writeMemoryKey?: unknown };
const ordered = (steps: unknown) => (Array.isArray(steps) ? steps as (StoredStep | null)[] : [])
  .map((s, idx) => ({ ...s, order: s?.order ?? idx })).sort((x, y) => x.order - y.order);
/** A name that two steps share names neither; a step that runs on the computer itself has no agent to ask. */
const canAsk = (steps: ReturnType<typeof ordered>, name: string) => {
  const [step, ...more] = steps.filter(s => s.name === name);
  return step !== undefined && more.length === 0 && own(step.config, "executionHost") !== "computer";
};

// Everything of an agent that another member can change and that decides what it does in a step.
const agentFields = { id: true, name: true, role: true, systemPrompt: true, tools: true, model: true, maxTokens: true,
  autonomy: true, modelMode: true, modelModeConfig: true, reasoningEffort: true } as const satisfies Prisma.AgentSelect;
type StepAgent = Prisma.AgentGetPayload<{ select: typeof agentFields }>;
// The name of the company stands in the step's prompt as trusted text, and any member can change it.
type Team = { name: string; agents: StepAgent[] };
/** The company and the agents a step of it can name, in the caller's tenant transaction. */
export const teamOf = async (tx: Prisma.TransactionClient, tenantId: string, companyId: string): Promise<Team> =>
  await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { name: true, agents: { select: agentFields, orderBy: { id: "asc" } } } })
    ?? { name: "", agents: [] };

/** The digest of what one step is and who does it. A scope counts only for the definition its owner saw. */
export function stepDefinition(step: StoredStep, agent: StepAgent, company: string): string {
  const { name, agentRole, config, parallel, readMemoryKeys, writeMemoryKey } = step;
  const parts = { company, step: { name, agentRole, config, parallel, readMemoryKeys, writeMemoryKey },
    // A level nobody set is left out, so what was allowed before levels were part of this stays allowed.
    agent: Object.fromEntries(Object.keys(agentFields).filter(key => key !== "reasoningEffort" || agent.reasoningEffort !== null)
      .map(key => [key, agent[key as keyof StepAgent]])) };
  // Through JSON once: a key without a value is the same as no key.
  return createHash("sha256").update("braavo.computer-step.v1\n" + canonicalJson(JSON.parse(JSON.stringify(parts)))).digest("hex");
}
const agentOf = (step: StoredStep, team: Team) =>
  typeof step.agentRole === "string" && step.agentRole ? stepAgent(team.agents, step.agentRole) : undefined;
const definitionOf = (step: StoredStep, team: Team) => {
  const agent = agentOf(step, team);
  return agent ? stepDefinition(step, agent, team.name) : null;
};
/** Everything the digest covers, for the person who allows it to read: from the same read as the digest. */
function readable(step: StoredStep, team: Team) {
  const agent = agentOf(step, team);
  if (!agent) return null;
  const { id: _id, name, role, systemPrompt, tools, model, ...settings } = agent;
  const { agentRole, config, parallel, readMemoryKeys, writeMemoryKey } = step;
  return { agent: name, role, instructions: systemPrompt, tools, model,
    settings: JSON.stringify({ company: team.name, agentRole, config, parallel, readMemoryKeys, writeMemoryKey, ...settings }, null, 2) };
}

/** What this person allowed the step at this place of the stored pipeline, or null. `changed`: the
 * step is no longer the one they allowed, so it permits nothing until they allow it again. */
export function permittedScope(pipeline: { steps: unknown; config: unknown }, team: Team, userId: string, stepIndex: number, name: string):
{ scope: ComputerScope; definition: string | null; changed: boolean } | null {
  const steps = ordered(pipeline.steps);
  if (steps[stepIndex]?.name !== name || !canAsk(steps, name)) return null;
  const parsed = storedSchema.safeParse(own(own(own(pipeline.config, scopesKey), userId), name));
  if (!parsed.success) return null;
  const { definition: allowed, look, ...rest } = parsed.data;
  // Said once, it permits nothing while the switch is off.
  const scope: ComputerScope = look && computerLookEnabled() ? { ...rest, look } : rest;
  const definition = definitionOf(steps[stepIndex], team);
  return { scope, definition, changed: definition === null || definition !== allowed };
}

const body = z.strictObject({ step: z.string().min(1).max(500), scope: computerScopeSchema.nullable(),
  // From the GET before it: a person allows the step they read, not one that was changed meanwhile.
  definition: z.string().max(64).optional() });
export const computerScopeRouter = Router();
const off = () => process.env.COMPUTER_ACTIONS !== "true";

computerScopeRouter.get("/:id/computer-scope", authMiddleware, async (req, res, next) => {
  try {
    if (off()) throw new AppError(404, "Not found");
    const auth = req.auth!;
    const found = await tenantTx(tx => tx.pipeline.findFirst({ where: { id: req.params.id as string, company: memberCompany(auth) },
      select: { steps: true, config: true, companyId: true } }));
    if (!found) throw new AppError(404, "Pipeline not found");
    const team = await tenantTx(tx => teamOf(tx, auth.tenantId, found.companyId));
    const steps = ordered(found.steps);
    // Their own computers, to name one when there are several.
    const computers = await tenantTx(tx => tx.executorCredential.findMany({ where: { tenantId: auth.tenantId, userId: auth.userId, revokedAt: null },
      select: { computerId: true, enrolledAt: true }, orderBy: { enrolledAt: "asc" }, take: 20 }));
    res.set("Cache-Control", "private, no-store");
    res.json({ computers, ...(computerLookEnabled() ? { looks: true } : {}), steps: steps.flatMap((s, idx) => {
      if (typeof s.name !== "string" || !canAsk(steps, s.name)) return [];
      const mine = permittedScope(found, team, auth.userId, idx, s.name);
      return [{ step: s.name, scope: mine?.scope ?? null, changed: mine?.changed ?? false, definition: definitionOf(s, team) ?? "",
        reads: readable(s, team) }];
    }) });
  } catch (err) { next(err); }
});

computerScopeRouter.put("/:id/computer-scope", authMiddleware, async (req, res, next) => {
  try {
    if (off()) throw new AppError(404, "Not found");
    const { step, scope, definition } = body.parse(req.body ?? {});
    if (scope?.look && !computerLookEnabled()) throw new AppError(400, "Looking at an app is switched off");
    const auth = req.auth!;
    const where = { id: req.params.id as string, company: memberCompany(auth) };
    const saved = await tenantTx(async tx => {
      const visible = await tx.pipeline.findFirst({ where, select: { id: true } });
      if (!visible) throw new AppError(404, "Pipeline not found");
      await tx.$queryRaw`SELECT p.id FROM pipelines p JOIN companies c ON c.id = p.company_id
        WHERE p.id = ${visible.id} AND c.tenant_id = ${auth.tenantId} FOR UPDATE OF p`;
      const found = await tx.pipeline.findFirst({ where, select: { steps: true, config: true, companyId: true, trigger: true } });
      if (!found) throw new AppError(404, "Pipeline not found");
      if (scope) {
        // Only who could approve an action can allow one to be asked for.
        const owner = await tx.user.findFirst({ where: { id: auth.userId, tenantId: auth.tenantId, emailVerifiedAt: { not: null },
          role: { in: ["ADMIN", "OWNER"] } }, select: { id: true } });
        if (!owner) throw new AppError(403, "Insufficient permissions");
        await assertSeatToLendComputer(auth, found.trigger, tx); // EK4-04: the same right as setting the schedule up
        const steps = ordered(found.steps);
        if (!canAsk(steps, step)) throw new AppError(409, "This pipeline has no single step of that name that an agent runs");
        if (!definition || definition !== definitionOf(steps.find(s => s.name === step)!, await teamOf(tx, auth.tenantId, found.companyId)))
          throw new AppError(409, "This step or its agent has changed. Read it again before you allow it");
        if (scope.computerId && !await tx.executorCredential.findFirst({ where: { tenantId: auth.tenantId, userId: auth.userId,
          computerId: scope.computerId, revokedAt: null }, select: { computerId: true } })) throw new AppError(409, "This computer is not enrolled");
        // With several and none named, no action could ever be asked for (computer-proposal.ts).
        if (!scope.computerId && await tx.executorCredential.count({ where: { tenantId: auth.tenantId, userId: auth.userId, revokedAt: null } }) > 1)
          throw new AppError(409, "Choose one of your computers");
      }
      // Entries instead of assignment: a step may be called "__proto__".
      const mine = Object.entries(object(own(own(found.config, scopesKey), auth.userId))).filter(([name]) => name !== step);
      if (scope) mine.push([step, { ...scope, definition }]);
      const all = Object.entries(object(own(found.config, scopesKey))).filter(([id]) => id !== auth.userId);
      if (mine.length) all.push([auth.userId, Object.fromEntries(mine)]);
      const { [scopesKey]: _before, ...config } = object(found.config);
      const row = await tx.pipeline.update({ where, data: { config: { ...config, ...(all.length ? { [scopesKey]: Object.fromEntries(all) } : {}) } as Prisma.InputJsonObject } });
      await tx.activityLog.create({ data: { tenantId: auth.tenantId, actor: auth.userId, action: "pipeline.computer_scope.update",
        // Everybody in the workspace can read this log: how many apps, not which.
        resource: "pipeline", resourceId: visible.id, details: { step, apps: scope?.apps.length ?? 0, window: Boolean(scope?.window), ...(scope?.look ? { look: true } : {}) } } });
      return row;
    }, { isolationLevel: "ReadCommitted" });
    // OTO-06: on a schedule this is what lets its runs ask on this person's computer.
    await bindSchedule(auth, saved, scope ? "allow" : "withdraw");
    res.json({ step, scope });
  } catch (err) { next(err); }
});
