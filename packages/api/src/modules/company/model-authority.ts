/**
 * MAL-08: who may put which model on an agent. Behind AGENT_MODEL_AUTHORITY (OFF): while it is off nothing here is
 * called and every route behaves as before. Design and limits: model-authority.md.
 *
 * The check runs when a model is CHOSEN. It never replaces the checks at the moment of a call (provider chain, team
 * policy, reservation): those still decide every dispatch, whatever is stored on the agent.
 */
import { AppError } from "../../middleware/error";
import { prisma } from "../../lib/db";
import { roleCan, type AppRole } from "../../lib/rbac";
import { isModelCompatibleWithProvider, LOCAL_PROVIDERS, PROVIDER_MODELS, resolveModelForProvider } from "../../services/ai-client";
import { buildTenantProviderChain, type ProviderChainLink } from "../../services/provider-chain";
import { teamModelBounds } from "../../services/team-model-policy";
import { listPrice, routeOf } from "../spend-cap/route-policy";
import { SPEND_STOPPED, SPEND_STOPPED_STATUS } from "../spend-cap/spend-stop";
import { BUDGET_CONFIG_KEY, computeBudgetStatus, parseMonthlyBudget, type BudgetStatus } from "./budget";
import { isSafeModelName } from "./model-mode-settings";
import { companyMonthCostUsd } from "./summary";

export const modelAuthorityEnabled = (): boolean => process.env.AGENT_MODEL_AUTHORITY === "true";

/** Why a model cannot be put on an agent now. `budget` is the only one a higher limit lifts. */
export type ModelRefusal = "no-provider" | "not-served" | "policy" | "no-price" | "budget-unreadable" | "budget";

export interface ModelAuthorityView {
  /** The acting role may change an agent's model at all. */
  canChange: boolean;
  /** The provider every agent of the tenant runs on first (head of its own chain); null when none is set up. */
  provider: string | null;
  source: "byok" | "local" | null;
  budget: BudgetStatus;
  refusal(model: string): ModelRefusal | null;
  /** The model a run really uses for a stored one: an incompatible id falls back to the tenant's own. */
  runsOn(model: string): string | null;
  /** Models worth offering. A local endpoint has no catalogue here, so only the configured one is known. */
  known: string[];
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A stored limit that does not parse is not "no limit". A missing key or null is. */
function budgetUnreadable(config: unknown): boolean {
  return record(config) && config[BUDGET_CONFIG_KEY] !== undefined && config[BUDGET_CONFIG_KEY] !== null
    && parseMonthlyBudget(config) === null;
}

export async function loadModelAuthority(
  input: { tenantId: string; companyId: string; role: string }, now: Date = new Date(),
): Promise<ModelAuthorityView> {
  const { tenantId, companyId } = input;
  const [company, chain, monthCostUsd] = await Promise.all([
    prisma.company.findFirst({ where: { id: companyId, tenantId }, select: { config: true } }),
    buildTenantProviderChain(tenantId),
    companyMonthCostUsd(tenantId, companyId, now),
  ]);
  if (!company) throw new AppError(404, "Company not found");
  const head: ProviderChainLink | undefined = chain[0];
  const route = head ? routeOf(head.source, head.provider) : null;
  const usable = head && (route === "tenant-key" || route === "local") ? head : undefined;
  const local = usable !== undefined && LOCAL_PROVIDERS.has(usable.provider);
  // A company without a paid run this month has spent nothing; a limit of 0 means paid calls are off, never unlimited.
  const budget = computeBudgetStatus(parseMonthlyBudget(company.config), Number(monthCostUsd ?? 0));
  const unreadable = budgetUnreadable(company.config);
  const bounds = teamModelBounds(tenantId, companyId);

  const refusal = (model: string): ModelRefusal | null => {
    if (!usable) return "no-provider";
    if (!isSafeModelName(model) || !isModelCompatibleWithProvider(usable.provider, model)) return "not-served";
    if (bounds && !bounds.allows({ ...usable.config, model })) return "policy";
    if (local) return null;
    if (process.env.PROVIDER_SPEND_CAP === "true" && listPrice(model) === null) return "no-price";
    if (unreadable) return "budget-unreadable";
    return budget.state === "over" || budget.limitUsd === 0 ? "budget" : null;
  };
  return {
    canChange: roleCan(input.role as AppRole, "agent:model"),
    provider: usable?.provider ?? null,
    source: usable ? (local ? "local" : "byok") : null,
    budget,
    refusal,
    runsOn: model => usable ? resolveModelForProvider(usable.provider, model, usable.config.model) : null,
    known: usable
      ? [...new Set([usable.config.model, ...(local ? [] : PROVIDER_MODELS[usable.provider])])].filter(isSafeModelName)
      : [],
  };
}

type ModelFields = { model?: unknown; modelModeConfig?: unknown };

/** Every model id a stored or requested agent names: its own and those of its model mode. */
function namedModels(fields: ModelFields): string[] {
  const config = record(fields.modelModeConfig) ? fields.modelModeConfig : {};
  return [fields.model, config.cheapModel, ...(Array.isArray(config.compareModels) ? config.compareModels : [])]
    .filter((m): m is string => typeof m === "string");
}

/**
 * Refuses a write that puts a NEW model on an agent when the role, the tenant's provider, the team policy or the
 * company limit does not allow it. A model the agent already has passes (an edit of the prompt sends it back), and so
 * does taking one away. Call it before the first write; `before` must be the locked row.
 */
export async function assertModelChange(input: {
  tenantId: string; companyId: string; role: string; before: ModelFields | null; after: ModelFields;
}): Promise<void> {
  if (!modelAuthorityEnabled()) return;
  const had = new Set(input.before ? namedModels(input.before) : []);
  // Within the row, a model of the mode list may become the main model and the reverse: it was already accepted there.
  const added = [...new Set(namedModels(input.after))].filter(model => !had.has(model));
  if (added.length === 0) return;
  if (!roleCan(input.role as AppRole, "agent:model")) {
    throw new AppError(403, "Changing the model of an agent needs an administrator", undefined, "MODEL_CHANGE_FORBIDDEN");
  }
  const authority = await loadModelAuthority(input);
  for (const model of added) {
    const reason = authority.refusal(model);
    if (reason === null) continue;
    if (reason === "budget") {
      throw new AppError(SPEND_STOPPED_STATUS, "Spend limit reached", { scope: "company", raiseCompanyId: input.companyId }, SPEND_STOPPED);
    }
    throw new AppError(422, "This model cannot be used in this company", { reason }, "MODEL_NOT_AVAILABLE");
  }
}

/** GET /companies/:id/models/options: what may be chosen now, for every agent of the company, and why not. */
export async function buildModelOptions(input: { tenantId: string; companyId: string; role: string }, now: Date = new Date()) {
  const [authority, agents] = await Promise.all([
    loadModelAuthority(input, now),
    prisma.agent.findMany({
      where: { companyId: input.companyId, company: { tenantId: input.tenantId } },
      select: { id: true, name: true, model: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
  ]);
  const used = agents.map(a => a.model).filter(m => isSafeModelName(m) && authority.refusal(m) !== "not-served");
  const models = authority.provider ? [...new Set([...authority.known, ...used])] : [];
  return {
    contract: "model-options-v1" as const,
    companyId: input.companyId,
    canChange: authority.canChange,
    provider: authority.provider,
    source: authority.source,
    budget: { state: authority.budget.state, limitUsd: authority.budget.limitUsd, spentUsd: authority.budget.spentUsd },
    options: models.map(model => ({ model, refusal: authority.refusal(model) })),
    agents: agents.map(a => {
      const model = isSafeModelName(a.model) ? a.model : null;
      const runsOn = authority.runsOn(a.model);
      return { id: a.id, name: a.name, model, runsOn: runsOn !== null && isSafeModelName(runsOn) ? runsOn : null };
    }),
    generatedAt: now.toISOString(),
  };
}
