/**
 * KOD-10: which second model reads the finished result of a step, and the check of that choice when it is saved.
 *
 * A step names it in its config (`reviewModel`, `reviewWait`), an agent in its `modelModeConfig` (the same two fields); the
 * step wins. The reading itself is in second-read.ts. Switch SECOND_MODEL_READ, default OFF: nothing is checked, offered,
 * asked or shown, and a stored name does nothing.
 */
import { normalizeModelModeConfig } from "@ai-company-os/core";
import { Prisma } from "@prisma/client";
import { roleCan, type AppRole } from "../../lib/rbac";
import { prisma } from "../../lib/db";
import { AppError } from "../../middleware/error";
import {
  isModelCompatibleWithProvider, LOCAL_PROVIDERS, PROVIDER_MODELS, resolveModelForProvider, type AIProviderType,
} from "../../services/ai-client";
import { buildTenantProviderChain, listTenantProviderLinks, type ProviderChainLink } from "../../services/provider-chain";
import { teamModelBounds } from "../../services/team-model-policy";
import { isSafeModelName } from "../company/model-mode-settings";
import { listPrice } from "../spend-cap/route-policy";
import { stepAgent } from "./step-agent";

/** Only the literal string "true" turns it on; read at call time. */
export const secondReadEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.SECOND_MODEL_READ === "true";

export interface ReaderChoice { model: string; wait: boolean }

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** What a step config names: a choice, `null` for nothing, or "invalid" for a value that is no model id. */
function namedIn(config: unknown): ReaderChoice | null | "invalid" {
  if (!record(config) || config.reviewModel === undefined || config.reviewModel === null) return null;
  return isSafeModelName(config.reviewModel) ? { model: config.reviewModel, wait: config.reviewWait === true } : "invalid";
}

/** The reading model of this step: its own, else the one of its agent. Nothing readable named: null. */
export function readerOf(step: { config?: unknown }, agent: { modelModeConfig?: unknown }): ReaderChoice | null {
  const own = namedIn(step.config);
  if (own !== null) return own === "invalid" ? null : own;
  const { reviewModel, reviewWait } = normalizeModelModeConfig(agent.modelModeConfig);
  return isSafeModelName(reviewModel) ? { model: reviewModel, wait: reviewWait === true } : null;
}

/** The agent's own ceiling for one step, its reading included; Infinity without one. */
export const stepCapUsd = (agent: { modelModeConfig?: unknown }): number => normalizeModelModeConfig(agent.modelModeConfig).budgetUsdCap ?? Infinity;

/**
 * The step config as the working model sees it: who reads its result is not its business. Nothing else in it: no config. Also
 * with the switch off: a stored name does nothing then.
 */
export function withoutReader(config: unknown): unknown {
  if (!record(config) || !("reviewModel" in config || "reviewWait" in config)) return config;
  const { reviewModel: _model, reviewWait: _wait, ...rest } = config;
  return Object.keys(rest).length ? rest : undefined;
}

/** Only the reading part of a step config, for a repeated step, which is given no other part of it. Switch off or none named: undefined. */
export function onlyReader(config: unknown): Record<string, unknown> | undefined {
  const own = secondReadEnabled() ? namedIn(config) : null;
  return own && own !== "invalid" ? { reviewModel: own.model, reviewWait: own.wait } : undefined;
}

/** One name for one model: a router's prefix, a dated snapshot and the two ways to write a version do not make another one. */
const family = (model: string): string => model.trim().toLowerCase().replace(/^.*\//, "").replace(/[.@_]/g, "-")
  .replace(/:[a-z]+$/, "").replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/, "");
export const sameModel = (a: string, b: string): boolean => family(a) === family(b);

const cloudCatalogue = (model: string): boolean => (Object.keys(PROVIDER_MODELS) as AIProviderType[])
  .some((provider) => !LOCAL_PROVIDERS.has(provider) && PROVIDER_MODELS[provider].includes(model));

/**
 * The tenant's own link that serves this model: one that is set to exactly this model, then the cloud provider whose model it
 * is. The customer's own server takes nearly every name, so it gets one it is not set to only when no cloud provider has it.
 */
export function linkFor(links: readonly ProviderChainLink[], model: string): ProviderChainLink | undefined {
  const able = links.filter((link) => isModelCompatibleWithProvider(link.provider, model));
  const link = able.find((one) => one.config.model === model) ?? able.find((one) => !LOCAL_PROVIDERS.has(one.provider))
    ?? (cloudCatalogue(model) ? undefined : able[0]);
  return link && { ...link, config: { ...link.config, model } };
}

const refuse = (where: string, why: string, code: string): never => {
  throw new AppError(422, `${where}: ${why}`, undefined, code);
};

/** What a choice is checked against. Read before a transaction, so that no second connection is needed while a row is locked. */
export interface ReaderScope {
  tenantId: string; companyId: string; role: string;
  links: ProviderChainLink[];
  /** What a run really uses for a stored model (the head of the tenant's chain). */
  runsOn: (model: string) => string;
}

export async function loadReaderScope(input: { tenantId: string; companyId: string; role: string }): Promise<ReaderScope> {
  const [links, chain] = await Promise.all([listTenantProviderLinks(input.tenantId), buildTenantProviderChain(input.tenantId)]);
  const head = chain[0];
  return { ...input, links, runsOn: (model) => head ? resolveModelForProvider(head.provider, model, head.config.model) : model };
}

/** Every model an agent names, to see whether an edit changes one. */
function models(agent: { model?: unknown; modelModeConfig?: unknown }): string {
  const { cheapModel, compareModels, reviewModel } = normalizeModelModeConfig(agent.modelModeConfig);
  return JSON.stringify([agent.model ?? null, cheapModel ?? null, compareModels ?? [], reviewModel ?? null]);
}

/** Every model that could write this agent's result. */
function authorsOf(agent: { model?: unknown; modelModeConfig?: unknown }, scope: ReaderScope): string[] {
  const { cheapModel, compareModels } = normalizeModelModeConfig(agent.modelModeConfig);
  return [agent.model, cheapModel, ...(compareModels ?? [])]
    .filter((m): m is string => typeof m === "string" && m.length > 0).map(scope.runsOn);
}

/**
 * Refuses a reading model that wrote the work itself or that no link of the tenant serves. `fresh`: it is a new choice, which
 * with AGENT_MODEL_AUTHORITY on needs the role and the team's policy of every other model choice.
 */
function assertReader(where: string, model: unknown, authors: readonly string[], scope: ReaderScope, fresh: boolean): void {
  if (!isSafeModelName(model)) return refuse(where, "the second model must be a plain model name.", "review_model_invalid");
  if (authors.some((author) => sameModel(author, model))) {
    return refuse(where, "the second model is the one that does the work. Choose another one.", "review_model_same");
  }
  if (!fresh) return;
  const link = linkFor(scope.links, model);
  if (!link) return refuse(where, "no connected provider serves the second model.", "review_model_not_served");
  if (process.env.AGENT_MODEL_AUTHORITY !== "true") return;
  if (!roleCan(scope.role as AppRole, "agent:model")) {
    throw new AppError(403, "Choosing a second model needs an administrator", undefined, "MODEL_CHANGE_FORBIDDEN");
  }
  const bounds = teamModelBounds(scope.tenantId, scope.companyId);
  if (bounds && !bounds.allows(link.config)) refuse(where, "the team's rules do not allow the second model.", "review_model_not_allowed");
}

const stepsOf = (steps: unknown): Array<Record<string, unknown>> => (Array.isArray(steps) ? steps : []).filter(record);
const named = (step: Record<string, unknown>): boolean => record(step.config) && step.config.reviewModel !== undefined && step.config.reviewModel !== null;

/**
 * The check when a workflow is saved. `before`: the saved steps. A name that already stands there is not looked up again, and
 * one that already stands on a step of the same agent is not judged again: a provider that was removed or became the first one
 * does not block every other edit. The reading itself looks at who wrote the result.
 */
export async function assertReaders(input: { tenantId: string; companyId: string; role: string; steps: unknown; before?: unknown; pipelineType?: string }): Promise<void> {
  if (!secondReadEnabled()) return;
  const steps = stepsOf(input.steps).filter(named);
  if (steps.length === 0) return;
  const before = stepsOf(input.before).filter(named).map((step) => [step.agentRole, (step.config as Record<string, unknown>).reviewModel] as const);
  const stands = (step: Record<string, unknown>): boolean => before.some(([role, model]) => role === step.agentRole && model === (step.config as Record<string, unknown>).reviewModel);
  const kept = new Set(before.map(([, model]) => model));
  const [scope, agents] = steps.every(stands) ? [undefined, []] : await Promise.all([
    loadReaderScope(input),
    prisma.agent.findMany({ where: { companyId: input.companyId, company: { tenantId: input.tenantId } }, orderBy: { id: "asc" },
      select: { id: true, name: true, role: true, model: true, modelModeConfig: true } }),
  ]);
  for (const step of steps) {
    const where = `Step "${String(step.name ?? "").slice(0, 80)}"`;
    const config = step.config as Record<string, unknown>;
    // A manager's workers, a computer and a step with signed inputs are read by nobody else: say so instead of never reading.
    if (input.pipelineType === "HIERARCHICAL" || config.executionHost === "computer" || "orderedApprovers" in config) {
      refuse(where, "a second model cannot read the result of such a step.", "review_model_step");
    }
    if (!scope || stands(step)) continue;
    const agent = typeof step.agentRole === "string" && step.agentRole ? stepAgent(agents, step.agentRole) : undefined;
    assertReader(where, config.reviewModel, agent ? authorsOf(agent, scope) : [], scope, !kept.has(config.reviewModel));
  }
}

/**
 * The modelModeConfig to store. A client that does not know the field leaves the stored reading model as it is; `null` takes
 * it away. Prisma's null (the client cleared every setting it knows) keeps it too.
 */
export function keepReader<T>(next: T, stored: unknown): T {
  const cleared = (next as unknown) === Prisma.DbNull;
  if (!secondReadEnabled() || (!cleared && (!record(next) || Object.getPrototypeOf(next) !== Object.prototype))) return next;
  const { reviewModel, reviewWait, ...rest } = (cleared ? {} : next) as Record<string, unknown>;
  if (reviewModel === null) return rest as T;
  if (reviewModel !== undefined) return { ...rest, reviewModel, ...(reviewWait === true ? { reviewWait } : {}) } as T;
  const old = normalizeModelModeConfig(stored);
  if (cleared && !old.reviewModel) return next;
  return (old.reviewModel ? { ...rest, reviewModel: old.reviewModel, ...(old.reviewWait ? { reviewWait: true } : {}) } : rest) as T;
}

/**
 * The check when an agent is saved: `after` as it will be stored. An edit that changes none of its models is not judged: what
 * the workspace's providers became since then must not keep anybody from renaming an agent or taking tools away from it.
 */
export function assertAgentReader(after: { model?: unknown; modelModeConfig?: unknown }, before: { model?: unknown; modelModeConfig?: unknown } | null, scope: ReaderScope | undefined): void {
  const model = secondReadEnabled() ? normalizeModelModeConfig(after.modelModeConfig).reviewModel : undefined;
  if (!model || (before && models(before) === models(after))) return;
  if (!scope) throw new AppError(503, "The model choices could not be read. Try again.");
  assertReader("Agent", model, authorsOf(after, scope), scope, normalizeModelModeConfig(before?.modelModeConfig).reviewModel !== model);
}

/** GET /companies/:id/second-readers: the models that may be chosen, each with the provider that would serve it. */
export async function readerModels(tenantId: string, companyId: string): Promise<Array<{ model: string; provider: AIProviderType; priced: boolean }>> {
  const links = await listTenantProviderLinks(tenantId);
  const bounds = teamModelBounds(tenantId, companyId);
  const seen = new Set<string>();
  return links.flatMap((link) => [link.config.model, ...(LOCAL_PROVIDERS.has(link.provider) ? [] : PROVIDER_MODELS[link.provider] ?? [])])
    .filter((model) => isSafeModelName(model) && !seen.has(model) && !!seen.add(model))
    .flatMap((model) => {
      const link = linkFor(links, model);
      if (!link || (bounds && !bounds.allows(link.config))) return [];
      return [{ model, provider: link.provider, priced: LOCAL_PROVIDERS.has(link.provider) || listPrice(model) !== null }];
    });
}
