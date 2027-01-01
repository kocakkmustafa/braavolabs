/**
 * KOD-10: which second model reads the finished result of a step, and the check of that choice when it is saved.
 *
 * A step names it in its config (`reviewModel`, `reviewWait`), an agent in its `modelModeConfig` (the same two fields); the
 * step wins. The reading itself is in second-read.ts. Switch SECOND_MODEL_READ, default OFF: nothing is checked, offered,
 * asked or shown, and a stored name does nothing.
 */
import { normalizeModelModeConfig } from "@ai-company-os/core";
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

/** The step config as the working model sees it: who reads its result is not its business. Nothing else in it: no config. */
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

/** The tenant's own link that serves this model. A link set to exactly this model comes first. */
export function linkFor(links: readonly ProviderChainLink[], model: string): ProviderChainLink | undefined {
  const able = links.filter((link) => isModelCompatibleWithProvider(link.provider, model));
  const link = able.find((one) => one.config.model === model) ?? able[0];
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
 * The check when a workflow is saved. `before`: the saved steps. A name that already stands there is not looked up again, so
 * that one removed provider does not block every other edit.
 */
export async function assertReaders(input: { tenantId: string; companyId: string; role: string; steps: unknown; before?: unknown; pipelineType?: string }): Promise<void> {
  if (!secondReadEnabled()) return;
  const steps = stepsOf(input.steps).filter(named);
  if (steps.length === 0) return;
  const kept = new Set(stepsOf(input.before).filter(named).map((step) => (step.config as Record<string, unknown>).reviewModel));
  const [scope, agents] = await Promise.all([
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
    const agent = typeof step.agentRole === "string" && step.agentRole ? stepAgent(agents, step.agentRole) : undefined;
    assertReader(where, config.reviewModel, agent ? authorsOf(agent, scope) : [], scope, !kept.has(config.reviewModel));
  }
}

/**
 * The modelModeConfig to store. A client that does not know the field leaves the stored reading model as it is; `null` takes
 * it away. Anything that is no plain object (also Prisma's null) passes as it is.
 */
export function keepReader<T>(next: T, stored: unknown): T {
  if (!secondReadEnabled() || !record(next) || Object.getPrototypeOf(next) !== Object.prototype) return next;
  const { reviewModel, reviewWait, ...rest } = next as Record<string, unknown>;
  if (reviewModel === null) return rest as T;
  if (reviewModel !== undefined) return { ...rest, reviewModel, ...(reviewWait === true ? { reviewWait } : {}) } as T;
  const old = normalizeModelModeConfig(stored);
  return (old.reviewModel ? { ...rest, reviewModel: old.reviewModel, ...(old.reviewWait ? { reviewWait: true } : {}) } : rest) as T;
}

/** The check when an agent is saved: `after` as it will be stored. Needs a scope only when a reading model stands in it. */
export function assertAgentReader(after: { model?: unknown; modelModeConfig?: unknown }, before: { modelModeConfig?: unknown } | null, scope: ReaderScope | undefined): void {
  const model = secondReadEnabled() ? normalizeModelModeConfig(after.modelModeConfig).reviewModel : undefined;
  if (!model) return;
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
