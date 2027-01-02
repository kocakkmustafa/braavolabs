// BRA-515 OTO-06: a schedule on a person's computer. The person who last set the schedule up is the
// owner of its work session (`work_sessions.schedule_pipeline_id`); every scheduled run joins that
// session and gets that owner, so their enrolled computer can claim its computer steps. Setting the
// schedule up is the consent: no approval per run. Approvals of risky actions
// are untouched. Contract: modules/run/scheduled-host.md, "Scheduled runs".
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { holdAccountOpen } from "../../lib/account-closure";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { sessionsEnabled } from "../../lib/work-session";
import { proposalPrefix } from "../run/anchor-run";
import { executorContractEnabled } from "../run/executor-dispatch";
import { canonicalJson } from "../skills-registry/signing";
import { mayAutomate } from "../team-seats/gate";
import { scopesKey } from "./public-pipeline";
import { lockSchedule } from "./schedule-policy";
import { agentFields, stepAgent, teamOf, type StepAgent, type Team } from "./step-agent";

type Tx = Prisma.TransactionClient;
type Scope = { tenantId: string; companyId: string; pipelineId: string };
type Saved = { id: string; companyId: string; trigger: string; schedule: string | null; scheduleTimeZone?: string | null; steps: unknown };

/** A session with this many runs is replaced: its readers load every member. */
const MEMBERS = 50;
const BOUND = "schedule_session.bind";
const CLOSED = "schedule_session.close";
const resource = "work_session";

export const scheduleSessionsEnabled = () => sessionsEnabled() && executorContractEnabled();

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// Through JSON once: a key without a value is no key.
const digest = (label: string, value: unknown) => createHash("sha256").update(label + "\n" + canonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex");

/** The first half of what the owner agreed to: the steps and when they run. A schedule without a zone of its own keeps the digest it had (OTO-04). */
export const definitionOf = (p: { schedule: string | null; scheduleTimeZone?: string | null; steps: unknown }) =>
  digest("braavo.schedule.v1", { schedule: p.schedule, ...(p.scheduleTimeZone ? { timeZone: p.scheduleTimeZone } : {}), steps: p.steps ?? [] });

/** The other half: who does the steps, with their instructions, tools and model, and the name of the company, which stands in their prompt. */
const teamDigest = (steps: unknown, team: Team) => digest("braavo.schedule-team.v1", { company: team.name,
  agents: (Array.isArray(steps) ? steps : []).map(step => {
    const role = object(step).agentRole;
    const agent = typeof role === "string" && role ? stepAgent(team.agents, role) : undefined;
    return agent ? Object.keys(agentFields).map(key => agent[key as keyof StepAgent]) : null;
  }) });

/** Has the pipeline anything for this person's computer: a step that runs there, or one that may ask for an action there? */
const computerStep = (p: { steps: unknown }) =>
  (Array.isArray(p.steps) ? p.steps : []).some(s => object(object(s).config).executionHost === "computer");
const usesComputer = (p: { steps: unknown; config: unknown }, userId: string) => computerStep(p) ||
  Object.keys(object(object(object(p.config)[scopesKey])[userId])).length > 0;

const live = (tx: Tx, { tenantId, companyId, pipelineId }: Scope) => tx.workSession.findFirst({
  where: { tenantId, companyId, schedulePipelineId: pipelineId, closed: false }, select: { id: true, ownerId: true },
});

async function close(tx: Tx, scope: Scope, id: string, actor: string, reason: string) {
  const { count } = await tx.workSession.updateMany({
    where: { id, tenantId: scope.tenantId, closed: false }, data: { closed: true, revision: { increment: 1 } },
  });
  if (count) await tx.activityLog.create({ data: { tenantId: scope.tenantId, actor, action: CLOSED, resource, resourceId: id,
    details: { pipelineId: scope.pipelineId, reason } } });
}

type Agreed = { definition: string; team: string };
const record = (tx: Tx, scope: Scope, id: string, actor: string, { definition, team }: Agreed) => tx.activityLog.create({ data: {
  tenantId: scope.tenantId, actor, action: BOUND, resource, resourceId: id, details: { pipelineId: scope.pipelineId, definition, team } } });

/** What the owner of this session agreed to last. */
const agreedTo = async (tx: Tx, tenantId: string, id: string): Promise<Record<string, unknown>> => object((await tx.activityLog.findFirst({
  where: { tenantId, action: BOUND, resource, resourceId: id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { details: true } }))?.details);

const open = (tx: Tx, { tenantId, companyId, pipelineId }: Scope, ownerId: string) => tx.workSession.create({
  data: { tenantId, companyId, ownerId, schedulePipelineId: pipelineId }, select: { id: true },
});

/** May this person own a schedule here? What the database asks of a new session, held until the transaction ends. */
async function mayOwn(tx: Tx, { tenantId, companyId }: Scope, userId: string): Promise<boolean> {
  if (!await holdAccountOpen(tx, tenantId, userId)) return false;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM company_members m
    JOIN companies c ON c.id = m.company_id AND c.tenant_id = m.tenant_id
    JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    WHERE m.company_id = ${companyId} AND m.tenant_id = ${tenantId} AND m.user_id = ${userId}
      AND m.role IN ('MEMBER','OWNER') AND c.status = 'ACTIVE' FOR SHARE OF c, m, u`;
  return rows.length === 1;
}

/**
 * After a person created, changed or resumed a schedule. `saved` is the row as they saved it: when somebody
 * else changed it since, that person's own call decides. What the person did:
 *   save      set the schedule up or changed it: it is theirs from now on
 *   keep      nothing about it changed (saved again, resumed while running): a session of somebody else stays
 *   allow     let one step ask for actions on their computer. That is no yes to steps that run there: such a
 *             schedule needs a save, and what they agreed to before stays as it was. Without such steps it is a yes to the
 *             agents as they are now
 *   withdraw  took such a permission back: may end their session, never opens one
 * Never fails the request: a session that no longer fits is found by its definition at the next tick.
 */
export async function bindSchedule(actor: { tenantId: string; userId: string }, saved: Saved, act: "save" | "keep" | "allow" | "withdraw" = "save"): Promise<void> {
  if (!scheduleSessionsEnabled()) return;
  const { tenantId, userId } = actor;
  const scope = { tenantId, companyId: saved.companyId, pipelineId: saved.id };
  try {
    await runWithTenant(tenantId, () => tenantTx(async tx => {
      // Before the company's row: the order in which the closing of an account locks them.
      if (!await holdAccountOpen(tx, tenantId, userId)) return;
      await lockSchedule(tx, scope);
      const now = await tx.pipeline.findFirst({ where: { id: saved.id, companyId: saved.companyId, company: { tenantId } },
        select: { trigger: true, schedule: true, scheduleTimeZone: true, steps: true, config: true } });
      const definition = definitionOf(saved);
      if (!now || now.trigger !== saved.trigger || definitionOf(now) !== definition) return;
      const session = await live(tx, scope);
      const mine = session?.ownerId === userId;
      if (session && !mine && act !== "save") return;
      if (!session && (act === "withdraw" || (act === "allow" && computerStep(now)))) return;
      const wanted = now.trigger === "SCHEDULED" && now.schedule !== null && usesComputer(now, userId) && await mayOwn(tx, scope, userId)
        && await mayAutomate(actor, now, tx);
      if (session && !(mine && wanted)) await close(tx, scope, session.id, userId, wanted ? "owner_changed" : "not_on_a_computer");
      if (!wanted || (mine && (act === "withdraw" || (act === "allow" && computerStep(now))))) return;
      const team = teamDigest(now.steps, await teamOf(tx, tenantId, saved.companyId));
      await record(tx, scope, session && mine ? session.id : (await open(tx, scope, userId)).id, userId, { definition, team });
    }, { isolationLevel: "ReadCommitted" }));
  } catch (err) {
    logger.warn({ pipelineId: saved.id, err }, "Schedule not bound to a computer; its computer steps will not run");
  }
}

/**
 * In the transaction in which a person changes an agent, with its row locked; `before` is that row as it was. Their own schedules
 * go on with it, when what they agreed to stood until now. A schedule of anybody else ends at its next tick (admitToSession).
 */
export async function followOwnChange(tx: Tx, { tenantId, userId }: { tenantId: string; userId: string }, before: StepAgent & { companyId: string }): Promise<void> {
  if (!scheduleSessionsEnabled()) return;
  const { companyId } = before;
  const mine = await tx.workSession.findMany({ where: { tenantId, companyId, ownerId: userId, closed: false, schedulePipelineId: { not: null } },
    select: { id: true, schedulePipelineId: true } });
  if (!mine.length) return;
  // Both from one read: what somebody else changed at another agent meanwhile stands in both and is not agreed to here.
  const now = await teamOf(tx, tenantId, companyId);
  const then = { ...now, agents: now.agents.map(a => a.id === before.id ? before : a) };
  for (const { id, schedulePipelineId } of mine) {
    const pipelineId = schedulePipelineId!;
    const row = await tx.pipeline.findFirst({ where: { id: pipelineId, companyId, company: { tenantId } }, select: { steps: true } });
    const agreed = await agreedTo(tx, tenantId, id);
    if (!row || typeof agreed.definition !== "string" || agreed.team !== teamDigest(row.steps, then)) continue;
    const team = teamDigest(row.steps, now);
    if (team !== agreed.team) await record(tx, { tenantId, companyId, pipelineId }, id, userId, { definition: agreed.definition, team });
  }
}

/** For each of these schedules that uses this person's computer: its newest run, when that run is theirs. */
export async function ownScheduleRuns({ tenantId, userId }: { tenantId: string; userId: string }, pipelineIds: string[]): Promise<Map<string, string>> {
  return runWithTenant(tenantId, () => tenantTx(async tx => {
    const mine = await tx.workSession.findMany({ where: { tenantId, ownerId: userId, closed: false, schedulePipelineId: { in: pipelineIds } },
      select: { schedulePipelineId: true } });
    const newest = new Map<string, string>();
    for (const pipelineId of mine.flatMap(s => s.schedulePipelineId ?? [])) {
      const run = await tx.run.findFirst({ where: { tenantId, pipelineId, trigger: "scheduled", NOT: { id: { startsWith: proposalPrefix } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, ownerUserId: true } });
      // A newer run without them: their older one would be read as the last one.
      if (run?.ownerUserId === userId) newest.set(pipelineId, run.id);
    }
    return newest;
  }));
}

/** Has this schedule an open session, and whose? Asked once per tick, before the locks. */
export async function scheduleSession(scope: Scope): Promise<{ ownerId: string | null } | null> {
  if (!scheduleSessionsEnabled()) return null;
  return runWithTenant(scope.tenantId, () => tenantTx(tx => live(tx, scope)));
}

/** First thing in the tick's transaction: the closing of an account locks the workspace before the company. */
export const holdScheduleOwner = async (tx: Tx, scope: Scope, { ownerId }: { ownerId: string | null }) => {
  if (ownerId) await holdAccountOpen(tx, scope.tenantId, ownerId); // admitToSession acts on the answer
};

/**
 * Under the schedule's lock: the session a new scheduled run joins, or null. Null is a run without an owner, as
 * before OTO-06: server steps run, computer steps fail closed. Closes a session whose owner left or did not
 * agree to what the schedule is now.
 */
export async function admitToSession(tx: Tx, scope: Scope, current: { schedule: string | null; scheduleTimeZone?: string | null; steps: unknown }):
Promise<{ sessionId: string; ownerUserId: string } | null> {
  const { tenantId, companyId, pipelineId } = scope;
  const session = await live(tx, scope);
  if (!session) return null;
  const end = async (reason: string) => { await close(tx, scope, session.id, "system", reason); return null; };
  const ownerUserId = session.ownerId;
  if (!ownerUserId || !await mayOwn(tx, scope, ownerUserId)) return end("owner_unavailable");
  // Whoever has no seat (any more) lends no computer, whenever they set this up (EK4-04).
  if (!await mayAutomate({ tenantId, userId: ownerUserId }, { trigger: "SCHEDULED" }, tx)) return end("owner_without_seat");
  const definition = definitionOf(current);
  const agreed = await agreedTo(tx, tenantId, session.id);
  if (agreed.definition !== definition) return end("definition_changed");
  const team = teamDigest(current.steps, await teamOf(tx, tenantId, companyId));
  if (agreed.team !== team) return end("agent_changed");
  // One run whose owner was changed makes the whole session unreadable (readWorkSession): start a new one.
  const members = await tx.workSessionRun.findMany({ where: { tenantId, sessionId: session.id }, select: { runId: true } });
  const readable = await tx.run.count({ where: { tenantId, workspaceId: companyId, ownerUserId, pipelineId, id: { in: members.map(m => m.runId) } } });
  if (members.length < MEMBERS && readable === members.length) return { sessionId: session.id, ownerUserId };
  await close(tx, scope, session.id, "system", "renewed");
  const next = await open(tx, scope, ownerUserId);
  await record(tx, scope, next.id, "system", { definition, team });
  return { sessionId: next.id, ownerUserId };
}

/** Immediately before the insert of the run; the database trigger consumes the mark and links the run. */
export const joinSession = (tx: Tx, sessionId: string) => tx.$queryRaw`SELECT set_config('app.work_session', ${sessionId}, true)`;
