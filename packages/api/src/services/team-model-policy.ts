import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { AppError } from "../middleware/error";
import { prisma } from "../lib/db";
import { currentTenantId } from "../lib/tenant-context";
import type { AIClientConfig } from "./ai-client";
import { assertReasoningEffortSupported, type ReasoningEffort } from "./reasoning-effort";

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
const actors = new AsyncLocalStorage<Actor & { companyId?: string }>();

// Only bind the authenticated request, never identity fields from a job or prompt.
export function withTeamActor<T>({ tenantId, userId, role }: Actor, companyId: string | undefined, run: () => T): T {
  return actors.run({ tenantId, userId, role, companyId }, run);
}

export class TeamModelDenied extends AppError {
  constructor() { super(403, "Team model policy denied dispatch"); }
}

// Server-owned snapshot. Once a tenant opts in, every company needs an explicit
// rule. Never interpret missing attribution or malformed configuration as OFF.
export function teamDispatch(tenant?: string, team?: Team, chainTenant?: string) {
  const raw = process.env.TEAM_MODEL_POLICIES;
  if (raw === undefined) return;
  let rules: z.infer<typeof policies>;
  try { rules = policies.parse(JSON.parse(raw)); }
  catch { throw new TeamModelDenied(); }

  const actor = actors.getStore();
  const ids = [tenant, chainTenant, team?.tenantId, actor?.tenantId, currentTenantId()].filter(x => x !== undefined);
  const tenantId = ids[0];
  if (!tenantId || ids.some(value => value !== tenantId)) throw new TeamModelDenied();
  if (!rules.some(rule => rule.tenantId === tenantId)) return;
  if (!actor?.companyId || !actor.userId || (team && team.companyId !== actor.companyId)) throw new TeamModelDenied();
  const { companyId, userId, role } = actor;
  const matches = rules.filter(rule => rule.tenantId === tenantId && rule.companyId === companyId);
  if (matches.length !== 1) throw new TeamModelDenied();
  const [rule] = matches;

  return async (config: AIClientConfig, requested?: ReasoningEffort) => {
    // An arbitrary proxy cannot attest the identity of a catalog model.
    if (config.baseUrl?.trim() || !rule.allowed.some(m => m.provider === config.provider && m.model === config.model)) {
      throw new TeamModelDenied();
    }
    const ceiling = rule.maxEffort;
    const effort = ceiling && (requested === undefined || levels.indexOf(requested) > levels.indexOf(ceiling))
      ? ceiling : requested;
    assertReasoningEffortSupported(config, effort);
    const member = await prisma.companyMember.findFirst({
      where: { tenantId, companyId, userId, company: { tenantId }, user: { tenantId } },
      select: { user: { select: { role: true } } },
    }).catch(() => { throw new TeamModelDenied(); });
    if (!member || member.user.role !== role) throw new TeamModelDenied();
    return effort;
  };
}
