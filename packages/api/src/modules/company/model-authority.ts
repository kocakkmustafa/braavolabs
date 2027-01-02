/**
 * MAL-08: who may put which model on an agent. Behind AGENT_MODEL_AUTHORITY (OFF): while it is off nothing here is
 * called and every route behaves as before. Design and limits: model-authority.md.
 *
 * The check runs when a model is CHOSEN. It never replaces the checks at the moment of a call (provider chain, team
 * policy, reservation): those still decide every dispatch, whatever is stored on the agent.
 */
import { resolveEffectiveModelMode, type ModelMode } from "@ai-company-os/core";
import { AppError } from "../../middleware/error";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { roleCan, type AppRole } from "../../lib/rbac";
import { requireMemberCompany } from "../../lib/company-scope";
import {
  isModelCompatibleWithProvider, LOCAL_PROVIDERS, PROVIDER_MODELS, resolveModelForProvider, type AIClientConfig, type AIProviderType,
} from "../../services/ai-client";
import { buildTenantProviderChain, listTenantProviderLinks, type ProviderChainLink } from "../../services/provider-chain";
import { REASONING_EFFORTS, supportedReasoningEfforts, type ReasoningEffort } from "../../services/reasoning-effort";
import { teamModelBounds } from "../../services/team-model-policy";
import { tenantBudgetSet } from "../../lib/provider-authority";
import { clientUsage } from "../../lib/usage-report-store";
import { platformExposure } from "../jobs/goal-budget-check";
import { listPrice, routeOf } from "../spend-cap/route-policy";
import { SPEND_STOPPED, SPEND_STOPPED_STATUS } from "../spend-cap/spend-stop";
import { BUDGET_CONFIG_KEY, computeBudgetStatus, parseMonthlyBudget, type BudgetStatus } from "./budget";
import { monthStartUtc } from "./models-overview";
import { isSafeModelName, parseAutoSelectionEnabled, parseCompanyModelMode } from "./model-mode-settings";
import { companyMonthCostUsd } from "./summary";

export const modelAuthorityEnabled = (): boolean => process.env.AGENT_MODEL_AUTHORITY === "true";

/** The one place that asks the role; rbac-coverage.test.ts looks for this call. */
const mayChooseModel = (role: string): boolean => roleCan(role as AppRole, "agent:model");

/** Why a model cannot be put on an agent now. `budget` is the only one a higher limit lifts. */
export type ModelRefusal = "no-provider" | "not-served" | "policy" | "no-price" | "budget-unreadable" | "budget" | "effort";

export interface ModelAuthorityView {
  /** The acting role may change an agent's model at all. */
  canChange: boolean;
  /** The provider every agent of the tenant runs on first (head of its own chain); null when none is set up. */
  provider: string | null;
  source: "byok" | "local" | null;
  budget: BudgetStatus;
  /** What the company limit says to any metered (not local) call now. */
  limitRefusal: "budget" | "budget-unreadable" | null;
  /** There is a limit, but what counts against it cannot be told now. */
  monthUnknown: boolean;
  /** The team policy lets the company use this provider and model; true without a policy. */
  policyAllows(config: AIClientConfig): boolean;
  refusal(model: string): ModelRefusal | null;
  /** The effort levels a run of this stored model takes, up to the team ceiling. Empty: only the model's default. */
  efforts(model: string): ReasoningEffort[];
  /** The model a run really uses for a stored one: an incompatible id falls back to the tenant's own. */
  runsOn(model: string): string | null;
  /** The mode of an agent of this company that has none of its own. */
  inheritedMode: ModelMode;
  /** Models worth offering. A local endpoint has no catalogue here, so only the configured one is known. */
  known: string[];
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const effectiveMode = (config: unknown, agentMode: ModelMode | null): ModelMode => resolveEffectiveModelMode({
  agentMode, companyMode: parseCompanyModelMode(config), autoSelectionEnabled: parseAutoSelectionEnabled(config),
}).mode;
const inheritedMode = (config: unknown): ModelMode => effectiveMode(config, null);

/** A stored limit that does not parse is not "no limit". A missing key or null is. */
function budgetUnreadable(config: unknown): boolean {
  return record(config) && config[BUDGET_CONFIG_KEY] !== undefined && config[BUDGET_CONFIG_KEY] !== null
    && parseMonthlyBudget(config) === null;
}

/**
 * What counts against the company limit this month, in USD; null when it cannot be told. While the spend cap is on every
 * call is measured against all of it: runs, chat, research and comparisons, holds still open, and what apps with their own
 * key reported. A reported call of unknown cost refuses every paid call under a limit, so the sum is not known then.
 * Without the cap nothing but runs is on record.
 */
async function countedMonthUsd(tenantId: string, companyId: string, now: Date): Promise<number | null> {
  // A company without a paid run this month has spent nothing.
  if (process.env.PROVIDER_SPEND_CAP !== "true") return Number(await companyMonthCostUsd(tenantId, companyId, now) ?? 0);
  const start = monthStartUtc(now);
  try {
    // One snapshot: a hold that settles meanwhile counts once.
    return await tenantTx(async tx => {
      const client = await clientUsage(tx, tenantId, { companyId, projectId: "", agentId: "", runId: "" }, start);
      if (client.unknownCostCalls !== 0) return null;
      return Number(await platformExposure(tx, tenantId, companyId, start) + client.company) / 1e6;
    }, { isolationLevel: "RepeatableRead" });
  } catch (err) {
    logger.warn({ err, companyId }, "Spend of the company could not be read for its model choices");
    return null;
  }
}

export async function loadModelAuthority(
  input: { tenantId: string; companyId: string; role: string }, now: Date = new Date(),
): Promise<ModelAuthorityView> {
  const { tenantId, companyId } = input;
  const [company, chain, spentUsd, tenantBudget] = await Promise.all([
    prisma.company.findFirst({ where: { id: companyId, tenantId }, select: { config: true } }),
    buildTenantProviderChain(tenantId),
    countedMonthUsd(tenantId, companyId, now),
    // As at the call: an unknown price is refused only while the customer has set a budget; unreadable counts as set.
    process.env.PROVIDER_SPEND_CAP === "true"
      ? tenantTx(tx => tenantBudgetSet(tx, tenantId)).catch(() => true) : null,
  ]);
  if (!company) throw new AppError(404, "Company not found");
  const head: ProviderChainLink | undefined = chain[0];
  const route = head ? routeOf(head.source, head.provider) : null;
  const usable = head && (route === "tenant-key" || route === "local") ? head : undefined;
  const local = usable !== undefined && LOCAL_PROVIDERS.has(usable.provider);
  // A limit of 0 means paid calls are off, never unlimited.
  const budget = computeBudgetStatus(parseMonthlyBudget(company.config), spentUsd);
  const monthUnknown = budget.limitUsd !== null && spentUsd === null;
  const unreadable = budgetUnreadable(company.config) || monthUnknown;
  const priceNeeded = tenantBudget !== null && (tenantBudget || unreadable || budget.limitUsd !== null);
  const bounds = teamModelBounds(tenantId, companyId);

  const limitRefusal = budget.state === "over" || budget.limitUsd === 0 ? "budget" as const
    : unreadable ? "budget-unreadable" as const : null;
  const policyAllows = (config: AIClientConfig) => !bounds || bounds.allows(config);

  const refusal = (model: string): ModelRefusal | null => {
    if (!usable) return "no-provider";
    if (!isSafeModelName(model) || !isModelCompatibleWithProvider(usable.provider, model)) return "not-served";
    if (!policyAllows({ ...usable.config, model })) return "policy";
    if (local) return null;
    if (priceNeeded && listPrice(model) === null) return "no-price";
    return limitRefusal;
  };
  const runsOn = (model: string) => usable ? resolveModelForProvider(usable.provider, model, usable.config.model) : null;
  const efforts = (model: string): ReasoningEffort[] => {
    const actual = runsOn(model);
    if (!usable || actual === null) return [];
    const ceiling = bounds?.maxEffort ? REASONING_EFFORTS.indexOf(bounds.maxEffort) : REASONING_EFFORTS.length;
    return supportedReasoningEfforts({ ...usable.config, model: actual }).filter(level => REASONING_EFFORTS.indexOf(level) <= ceiling);
  };
  return {
    canChange: mayChooseModel(input.role),
    provider: usable?.provider ?? null,
    source: usable ? (local ? "local" : "byok") : null,
    budget,
    limitRefusal,
    monthUnknown,
    policyAllows,
    refusal,
    efforts,
    runsOn,
    inheritedMode: inheritedMode(company.config),
    known: usable
      ? [...new Set([usable.config.model, ...(local ? [] : PROVIDER_MODELS[usable.provider])])].filter(isSafeModelName)
      : [],
  };
}

/** A refusal as an answer: only a reached limit is a spend stop, which a client may meet with raise-or-end. */
function refuse(reason: ModelRefusal, companyId: string): never {
  if (reason === "budget") {
    throw new AppError(SPEND_STOPPED_STATUS, "Spend limit reached", { scope: "company", raiseCompanyId: companyId }, SPEND_STOPPED);
  }
  throw new AppError(422, "This model cannot be used in this company", { reason }, "MODEL_NOT_AVAILABLE");
}

type ModelFields = { model?: unknown; modelMode?: unknown; modelModeConfig?: unknown; reasoningEffort?: unknown };

/** The model ids a stored or requested model mode names, next to the agent's own model. */
function modeModels(value: unknown): string[] {
  const config = record(value) ? value : {};
  return [config.cheapModel, ...(Array.isArray(config.compareModels) ? config.compareModels : [])]
    .filter((m): m is string => typeof m === "string");
}

/**
 * The models a write brings into use. The main model and the mode list are compared each with itself: an id that only
 * stood in the list was perhaps stored before the switch and never judged. Turning a mode on brings its whole list in.
 */
const turnsModeOn = (before: ModelFields | null, after: ModelFields): boolean =>
  after.modelMode !== undefined && after.modelMode !== (before?.modelMode ?? null) && after.modelMode !== "DIRECT";

function addedModels(before: ModelFields | null, after: ModelFields): string[] {
  const added = typeof after.model === "string" && after.model !== before?.model ? [after.model] : [];
  const modeOn = turnsModeOn(before, after);
  const list = modeModels(after.modelModeConfig === undefined ? before?.modelModeConfig : after.modelModeConfig);
  const had = new Set(modeOn ? [] : modeModels(before?.modelModeConfig));
  return [...new Set([...added, ...list.filter(model => !had.has(model))])];
}

/** The write may bring a model or a level in, so the authority is worth loading before a transaction is opened. */
export const touchesModel = (after: ModelFields): boolean =>
  modelAuthorityEnabled() && [after.model, after.modelMode, after.modelModeConfig, after.reasoningEffort].some(v => v !== undefined);

/** The authority for a write on an agent, loaded before its transaction. Undefined: switch off, or met again in the check. */
export async function authorityOfAgent(actor: { tenantId: string; role: string }, agentId: string): Promise<ModelAuthorityView | undefined> {
  if (!modelAuthorityEnabled()) return undefined;
  const agent = await prisma.agent.findFirst({ where: { id: agentId, company: { tenantId: actor.tenantId } }, select: { companyId: true } });
  if (!agent) return undefined;
  return loadModelAuthority({ tenantId: actor.tenantId, companyId: agent.companyId, role: actor.role }).catch(() => undefined);
}

/**
 * CASCADE without a named cheap model derives one from the agent's own (model-mode-runner.ts). Nobody chose it, so it
 * asks no role; but where the policy or an unknown price would refuse it at every call, the mode is not turned on.
 */
async function assertDerivedModel(authority: ModelAuthorityView, before: ModelFields | null, after: ModelFields, companyId: string): Promise<void> {
  const config = after.modelModeConfig === undefined ? before?.modelModeConfig : after.modelModeConfig;
  if (record(config) && typeof config.cheapModel === "string") return;
  const { deriveCheapModel } = await import("../pipeline/model-mode-runner");
  const derived = deriveCheapModel(String(after.model ?? before?.model ?? ""));
  const reason = derived === null ? null : authority.refusal(authority.runsOn(derived) ?? derived);
  if (reason === "policy" || reason === "no-price") refuse(reason, companyId);
}

/**
 * Refuses a write that puts a NEW model on an agent when the role, the tenant's provider, the team policy or the
 * company limit does not allow it. A model the agent already has passes (an edit of the prompt sends it back), and so
 * does taking one away. Call it before the first write; `before` must be the locked row. `authority` loaded before the
 * transaction keeps the check from waiting for a second connection while the row is locked.
 */
export async function assertModelChange(input: {
  tenantId: string; companyId: string; role: string; before: ModelFields | null; after: ModelFields;
  authority?: ModelAuthorityView;
}): Promise<void> {
  if (!modelAuthorityEnabled()) return;
  const added = addedModels(input.before, input.after);
  const effort = input.after.reasoningEffort;
  const newEffort = effort !== undefined && effort !== (input.before?.reasoningEffort ?? null);
  // Back to the mode of the company: which one that is, the authority says below.
  const inherits = input.after.modelMode === null && turnsModeOn(input.before, input.after);
  const cascades = input.after.modelMode === "CASCADE" && turnsModeOn(input.before, input.after);
  if (added.length === 0 && !newEffort && !cascades && !inherits) return;
  if ((added.length > 0 || newEffort) && !mayChooseModel(input.role)) {
    throw new AppError(403, "Changing the model of an agent needs an administrator", undefined, "MODEL_CHANGE_FORBIDDEN");
  }
  const authority = input.authority ?? await loadModelAuthority(input);
  for (const model of added) {
    const reason = authority.refusal(model);
    if (reason !== null) refuse(reason, input.companyId);
  }
  const derives = cascades || (inherits && authority.inheritedMode === "CASCADE" && input.before?.modelMode !== "CASCADE");
  if (derives) await assertDerivedModel(authority, input.before, input.after, input.companyId);
  // Back to the model's default is always possible. A level must exist for the model the agent will run on, and like a
  // model it is not set, higher or lower, while the limit is reached.
  if (newEffort && effort !== null) {
    const model = String(input.after.model ?? input.before?.model ?? "");
    if (!authority.efforts(model).some(level => level === effort)) refuse("effort", input.companyId);
    if (authority.source !== "local" && authority.limitRefusal) refuse(authority.limitRefusal, input.companyId);
  }
}

/**
 * The model mode of the company reaches every agent without its own. Any member may turn it, on purpose; but where
 * that takes the stored list of an agent into use, the list is judged as on the agent itself.
 */
export async function assertCompanyModeChange(input: {
  tenantId: string; companyId: string; role: string; before: unknown; after: unknown;
}): Promise<void> {
  if (!modelAuthorityEnabled()) return;
  const agents = await prisma.agent.findMany({
    where: { companyId: input.companyId, company: { tenantId: input.tenantId } },
    select: { model: true, modelMode: true, modelModeConfig: true },
  });
  const reached = agents.map(agent => ({
    agent, from: effectiveMode(input.before, agent.modelMode as ModelMode | null), to: effectiveMode(input.after, agent.modelMode as ModelMode | null),
  })).filter(a => a.from !== a.to && a.to !== "DIRECT");
  if (reached.length === 0) return;
  const authority = await loadModelAuthority(input);
  for (const { agent, from, to } of reached) {
    await assertModelChange({ ...input, before: { ...agent, modelMode: from }, after: { modelMode: to }, authority });
  }
}

/** GET /companies/:id/models/options: what may be chosen now, for every agent of the company, and why not. */
export async function buildModelOptions(input: { tenantId: string; companyId: string; role: string }, now: Date = new Date()) {
  const [authority, agents] = await Promise.all([
    loadModelAuthority(input, now),
    prisma.agent.findMany({
      where: { companyId: input.companyId, company: { tenantId: input.tenantId } },
      select: { id: true, name: true, model: true, reasoningEffort: true },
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
    budget: budgetView(authority.budget),
    options: models.map(model => ({ model, refusal: authority.refusal(model), reasoningEfforts: authority.efforts(model) })),
    agents: agents.map(a => {
      const model = isSafeModelName(a.model) ? a.model : null;
      const runsOn = authority.runsOn(a.model);
      return { id: a.id, name: a.name, model, runsOn: runsOn !== null && isSafeModelName(runsOn) ? runsOn : null,
        reasoningEffort: REASONING_EFFORTS.find(level => level === a.reasoningEffort) ?? null };
    }),
    generatedAt: now.toISOString(),
  };
}

type AskActor = { tenantId: string; userId: string; role: string };

/**
 * Ask is a question of the tenant, not of a run. When it names a company, that company's membership and limit bind it.
 * `provider` is the explicitly chosen one; without it the answer may come from any provider of the tenant, so it passes
 * a reached limit only when all of them are local.
 */
export async function assertAskAllowed(actor: AskActor, companyId: string | undefined, provider?: string): Promise<void> {
  if (!modelAuthorityEnabled() || companyId === undefined) return;
  await requireMemberCompany(companyId, actor);
  const authority = await loadModelAuthority({ tenantId: actor.tenantId, companyId, role: actor.role });
  // What is missing for a month that cannot be told, the call itself says best: the cost an administrator has to state.
  if (!authority.limitRefusal || (authority.limitRefusal === "budget-unreadable" && authority.monthUnknown)) return;
  const used = provider === undefined ? (await listTenantProviderLinks(actor.tenantId)).map(link => link.provider) : [provider as AIProviderType];
  if (used.length === 0 || used.some(p => !LOCAL_PROVIDERS.has(p))) refuse(authority.limitRefusal, companyId);
}

const budgetView = ({ state, limitUsd, spentUsd }: BudgetStatus) => ({ state, limitUsd, spentUsd });

/**
 * The Ask choices of one company: the tenant's list, each with why it cannot be used now. The budget is the one the
 * model options of the company send: a limit with no sum means that the month is not known, not that the limit cannot be read.
 */
export async function askOptionsOfCompany<T extends { provider: string; model: string }>(
  actor: AskActor, companyId: string, selections: T[],
): Promise<{ budget: ReturnType<typeof budgetView>; selections: Array<T & { refusal: ModelRefusal | null }> }> {
  await requireMemberCompany(companyId, actor);
  const [authority, links] = await Promise.all([
    loadModelAuthority({ tenantId: actor.tenantId, companyId, role: actor.role }), listTenantProviderLinks(actor.tenantId),
  ]);
  const judged = selections.map(selection => {
    const link = links.find(l => l.provider === selection.provider);
    const refusal = !link ? "no-provider" as const
      : !authority.policyAllows({ ...link.config, model: selection.model }) ? "policy" as const
      : LOCAL_PROVIDERS.has(link.provider) ? null : authority.limitRefusal;
    return { ...selection, refusal };
  });
  return { budget: budgetView(authority.budget), selections: judged };
}
