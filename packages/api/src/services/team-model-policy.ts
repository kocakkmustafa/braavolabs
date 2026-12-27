import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { AppError } from "../middleware/error";
import { prisma } from "../lib/db";
import { withRunRequester } from "../lib/member-key-scope";
import { currentTenantId, runWithTenant } from "../lib/tenant-context";
import type { AIClientConfig } from "./ai-client";
import { assertReasoningEffortSupported, supportedReasoningEfforts, type ReasoningEffort } from "./reasoning-effort";

const levels = ["low", "medium", "high"] as const;
const id = z.string().min(1).refine(value => value === value.trim());
const policies = z.array(z.object({
  tenantId: id,
  companyId: id,
  allowed: z.array(z.object({ provider: id, model: id }).strict()),
  maxEffort: z.enum(levels).optional(),
}).strict()).min(1);

type Actor = { tenantId: string; userId: string; role: string };
type Team = { tenantId: string; companyId: string };
const actors = new AsyncLocalStorage<Actor & { companyId?: string; runId?: string }>();

// Only bind the authenticated request, never identity fields from a job or prompt.
export function withTeamActor<T>({ tenantId, userId, role }: Actor, companyId: string | undefined, run: () => T): T {
  return actors.run({ tenantId, userId, role, companyId }, run);
}

export class TeamModelDenied extends AppError {
  /** `rulesUnreadable`: not a rule but a failed read refused the call. The text is the same. */
  constructor(readonly rulesUnreadable = false) { super(403, "Team model policy denied dispatch"); }
}

// Server-owned snapshot. Once a tenant opts in, every company needs an explicit
// rule. Never interpret missing attribution or malformed configuration as OFF.
function readRules(): z.infer<typeof policies> | undefined {
  const raw = process.env.TEAM_MODEL_POLICIES;
  if (raw === undefined) return;
  try { return policies.parse(JSON.parse(raw)); }
  catch { throw new TeamModelDenied(true); }
}

/**
 * What the policy lets this company choose, for a setter or a picker (MAL-08). undefined = the tenant has no policy.
 * Fail closed like the dispatch: an unreadable policy, or an opted-in tenant without exactly one rule for the company,
 * allows nothing. Never a permission to dispatch: that is still teamDispatch, per attempt.
 */
export function teamModelBounds(tenantId: string, companyId: string):
  { allows: (config: AIClientConfig) => boolean; maxEffort?: ReasoningEffort } | undefined {
  let rules: ReturnType<typeof readRules>;
  try { rules = readRules(); } catch { return { allows: () => false }; }
  if (!rules || !rules.some(rule => rule.tenantId === tenantId)) return undefined;
  const matches = rules.filter(rule => rule.tenantId === tenantId && rule.companyId === companyId);
  if (matches.length !== 1) return { allows: () => false };
  const [rule] = matches;
  // Under a ceiling the dispatch always sends a level, also when none is set: a model without it would be refused there.
  return { allows: config => ruleAllows(rule, config) && (!rule.maxEffort || supportedReasoningEfforts(config).includes(rule.maxEffort)),
    maxEffort: rule.maxEffort };
}

/** An arbitrary proxy cannot attest the identity of a catalog model. */
function ruleAllows(rule: z.infer<typeof policies>[number], config: AIClientConfig): boolean {
  return !config.baseUrl?.trim() && rule.allowed.some(m => m.provider === config.provider && m.model === config.model);
}

export function teamDispatch(tenant?: string, team?: Team, chainTenant?: string) {
  const rules = readRules();
  if (!rules) return;

  const actor = actors.getStore();
  const ids = [tenant, chainTenant, team?.tenantId, actor?.tenantId, currentTenantId()].filter(x => x !== undefined);
  const tenantId = ids[0];
  if (!tenantId || ids.some(value => value !== tenantId)) throw new TeamModelDenied();
  if (!rules.some(rule => rule.tenantId === tenantId)) return;
  if (!actor?.companyId || !actor.userId || (team && team.companyId !== actor.companyId)) throw new TeamModelDenied();
  const { companyId, userId, role, runId } = actor;
  const matches = rules.filter(rule => rule.tenantId === tenantId && rule.companyId === companyId);
  if (matches.length !== 1) throw new TeamModelDenied();
  const [rule] = matches;

  return async (config: AIClientConfig, requested?: ReasoningEffort) => {
    if (!ruleAllows(rule, config)) throw new TeamModelDenied();
    const ceiling = rule.maxEffort;
    const effort = ceiling && (requested === undefined || levels.indexOf(requested) > levels.indexOf(ceiling))
      ? ceiling : requested;
    // The caller's own unsupported effort keeps its own error; one that only the rule imposes is a refusal by the rule.
    try { assertReasoningEffortSupported(config, effort); }
    catch (err) { throw effort === requested ? err : new TeamModelDenied(); }
    // Bound to the decision's tenant so the restricted runtime role (row-level
    // security) can see the row from a system-scoped worker too.
    const member = await runWithTenant(tenantId, () => prisma.companyMember.findFirst({
      where: { tenantId, companyId, userId, company: { tenantId }, user: { tenantId } },
      select: { user: { select: { role: true } } },
    })).catch(() => { throw new TeamModelDenied(true); });
    if (!member || member.user.role !== role) throw new TeamModelDenied();
    // A worker actor holds only while it still owns the run (ownership can move mid-run).
    if (runId) {
      const owned = await runWithTenant(tenantId, () => prisma.run.findFirst({
        where: { id: runId, ownerUserId: userId, pipeline: { companyId, company: { tenantId } } }, select: { id: true },
      })).catch(() => { throw new TeamModelDenied(true); });
      if (!owned) throw new TeamModelDenied();
    }
    return effort;
  };
}

// MAL-11 worker identity. A queued pipeline run has no request, so the only
// trusted actor is the run's server-written owner (set from the authenticated
// starter), never a job payload. Tenant and company come from the run's own
// pipeline row and the current role is re-read under that tenant; each attempt
// then rechecks membership and role as for a request. Without a configured
// policy for the tenant nothing is read or bound; an ownerless (scheduled,
// webhook, system) or unreadable run stays unbound, so a configured policy
// refuses its dispatch.
// The queued tenant only narrows the lookup (the runner refuses a mismatch too);
// a job without one is never attributed.
// A request that acts on the run (MAL-11 b rerun) passes its authenticated user:
// only the owner may spend under the owner's identity, anyone else stays unbound.
// EKP-03 c: that user is also kept, policy or not, for the member-key route.
export function withRunOwnerActor<T>(
  runId: string, queuedTenantId: string | undefined, run: () => Promise<T>, requesterUserId?: string,
): Promise<T> {
  return requesterUserId === undefined ? bindRunOwner(runId, queuedTenantId, run)
    : withRunRequester(requesterUserId, () => bindRunOwner(runId, queuedTenantId, run, requesterUserId));
}

async function bindRunOwner<T>(
  runId: string, queuedTenantId: string | undefined, run: () => Promise<T>, requesterUserId?: string,
): Promise<T> {
  let rules: z.infer<typeof policies> | undefined;
  try { rules = readRules(); } catch { return run(); }
  if (!rules || !queuedTenantId || !rules.some(rule => rule.tenantId === queuedTenantId)) return run();
  const row = await prisma.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId: queuedTenantId } } },
    select: { ownerUserId: true, tenantId: true, pipeline: { select: { companyId: true, company: { select: { tenantId: true } } } } },
  }).catch(() => null);
  const tenantId = row?.pipeline.company.tenantId;
  const userId = row?.ownerUserId;
  if (!row || !tenantId || !userId || (row.tenantId !== null && row.tenantId !== tenantId)) return run();
  if (requesterUserId !== undefined && requesterUserId !== userId) return run();
  if (!rules.some(rule => rule.tenantId === tenantId)) return run();
  const user = await runWithTenant(tenantId, () => prisma.user.findFirst({
    where: { id: userId, tenantId }, select: { role: true },
  })).catch(() => null);
  if (!user) return run();
  return actors.run({ tenantId, userId, role: user.role, companyId: row.pipeline.companyId, runId }, run);
}
