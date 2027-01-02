import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { runWithTenant } from "../../lib/tenant-context";
import type { ProviderChainLink, UserAIConfigRow } from "../../services/provider-chain";
import type { ToolDefinition } from "../agent/registry";
import type { McpTool } from "../../lib/mcp";
import { canonicalize } from "../approval/exact-action";
import { parseAutoSelectionEnabled, parseCompanyModelMode } from "../company/model-mode-settings";
import { isMemberInput } from "./foreign-data";
import { hasOrderedReview } from "./ordered-review-signer";

// EKP-08 w: everything a step with named reviewers will work with, read from the database.
// The reviewers sign the SHA-256 of all of it; the executor may only run what matches.
// Modules that read the environment or open a connection are loaded where they are used: this file is behind a flag.
type Tx = Prisma.TransactionClient;
type Step = { name: string; agentRole: string; order: number; config?: unknown };

/** What the step's prompt is built from besides its own definition. */
export type Received = { input: unknown; memory: Record<string, unknown>; companyName: string; memberInput: boolean };
/** Which models may answer: the company's mode settings and its providers in failover order. No key, no secret part of an address. */
export type SignedModels = {
  mode: string | null; autoSelection: boolean; localEngine: boolean;
  providers: Array<{ provider: string; model: string; endpoint: string | null; endpointDigest: string | null }>;
  /** Set only where a run may be paid with its owner's own keys: the providers those keys are for. */
  ownerKeys: string[] | null;
};
export type SignedConnector = { name: string; title: string; profile: string | null; description: string; server: string; parameters: unknown; digest: string };

/** What the model reads in front of a connector tool's description: the connector and, for an extra account, its profile. */
export const connectorTitle = ({ title, profile }: Pick<SignedConnector, "title" | "profile">) => profile === null ? title : `${title} / ${profile}`;
type Install = Prisma.TenantConnectorGetPayload<{ include: { connector: true } }>;

export const digest = (value: unknown) => createHash("sha256").update(canonicalize(value ?? null)).digest("hex");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Positions of the steps that share this step's `order`, itself included. */
export function groupOf(steps: readonly Step[], stepIndex: number): number[] {
  return steps.flatMap((s, i) => s.order === steps[stepIndex]?.order ? [i] : []);
}

/** Names of the steps whose results are this step's input. None: it gets the run's own input. */
export function inputSteps(steps: readonly Step[], stepIndex: number): string[] {
  const start = groupOf(steps, stepIndex)[0];
  return start > 0 ? groupOf(steps, start - 1).map(i => steps[i].name) : [];
}

/**
 * The steps that must have completed before this one may start: every earlier group, then of its own group the steps
 * without reviewers and the reviewed ones before it. The runner starts them in exactly this order (runner.ts).
 */
export function stepsBefore(steps: readonly Step[], stepIndex: number): number[] {
  const group = groupOf(steps, stepIndex);
  return steps.flatMap((s, i) => i < group[0] || (group.includes(i) && i !== stepIndex && (!hasOrderedReview(s) || i < stepIndex)) ? [i] : []);
}

export type HistoryRow = { id: string; stepIndex: number; status: string; output: unknown };

/** The values of the step's memory keys, as the executor picks them. */
export function readMemory(step: unknown, memory: ReadonlyMap<string, unknown>): Record<string, unknown> {
  const keys = (step as { readMemoryKeys?: unknown } | null)?.readMemoryKeys;
  const out: Record<string, unknown> = {};
  if (Array.isArray(keys)) for (const key of keys) if (typeof key === "string" && memory.has(key)) out[key] = memory.get(key);
  return out;
}

/** Input and shared memory of a step, rebuilt from stored results the way the runner restores them. `history` is oldest first. */
export function receivedFrom(run: { input: unknown; trigger?: string | null; ownerUserId?: string | null; idempotencyKey?: string | null },
  steps: readonly Step[], stepIndex: number, history: readonly HistoryRow[], companyName: string): Received {
  const start = groupOf(steps, stepIndex)[0];
  const outputs = new Map<number, unknown>();
  for (const row of history) if (row.status === "COMPLETED") outputs.set(row.stepIndex, row.output);
  let input = run.input;
  if (start > 0) {
    const previous = groupOf(steps, start - 1).map(i => outputs.get(i));
    input = previous.length === 1 ? previous[0] : previous;
  }
  const memory = new Map<string, unknown>();
  for (let i = 0; i < start; i++) {
    const key = (steps[i] as { writeMemoryKey?: unknown }).writeMemoryKey;
    if (typeof key === "string" && key) memory.set(key, outputs.get(i));
  }
  return { input, memory: readMemory(steps[stepIndex], memory), companyName, memberInput: isMemberInput(run, input) };
}

/** The server only: a stored address may carry a user name, a password, a query or a path that opens it. */
function endpoint(url: string | undefined): string | null {
  if (!url) return null;
  try { const u = new URL(url); return `${u.protocol}//${u.host}`; } catch { return "unreadable"; }
}

export function signedProviders(chain: readonly ProviderChainLink[]): SignedModels["providers"] {
  return chain.map(({ config }) => ({ provider: config.provider, model: config.model,
    endpoint: endpoint(config.baseUrl), endpointDigest: config.baseUrl ? sha(config.baseUrl) : null }));
}

/** The parts of `Company.config` that pick a model. */
export const companyModels = (config: unknown) => ({
  mode: parseCompanyModelMode(config) ?? null, autoSelection: parseAutoSelectionEnabled(config) === true });

export async function loadModels(tx: Tx, tenantId: string, companyId: string, companyConfig: unknown, ownerUserId: string | null): Promise<SignedModels> {
  const { tenantProviderChain } = await import("../../services/provider-chain");
  const { env } = await import("../../config/env");
  const rows = await tx.userAIConfig.findMany({ where: { tenantId } });
  const own = process.env.MEMBER_PROVIDER_KEYS === "true" && process.env.PROVIDER_SPEND_CAP === "true";
  const keys = own && ownerUserId ? await tx.memberProviderKey.findMany({
    // The memory key answers no step.
    where: { tenantId, provider: { not: "VOYAGE" }, membership: { tenantId, companyId, userId: ownerUserId } }, select: { provider: true } }) : [];
  return { ...companyModels(companyConfig), localEngine: env.LLM_PROVIDER === "local",
    providers: signedProviders(tenantProviderChain(rows as unknown as UserAIConfigRow[], tenantId)), ownerKeys: own ? keys.map(k => String(k.provider)).sort() : null };
}

/** The connector tools an agent lists by name, with everything that decides what such a tool is and where it goes. */
export async function loadConnectors(tx: { tenantConnector: { findMany: (args: Prisma.TenantConnectorFindManyArgs) => PromiseLike<unknown> } }, tenantId: string, toolNames: unknown): Promise<SignedConnector[]> {
  const listed = new Set(Array.isArray(toolNames) ? toolNames.filter(n => typeof n === "string" && n.startsWith("mcp_")) : []);
  if (listed.size === 0) return [];
  const installs = await tx.tenantConnector.findMany({ where: { tenantId, isEnabled: true }, include: { connector: true }, orderBy: { id: "asc" } }) as Install[];
  return connectorsOf(installs, listed);
}

async function connectorsOf(installs: readonly Install[], listed: ReadonlySet<unknown>): Promise<SignedConnector[]> {
  const { makeConnectorToolName } = await import("../marketplace/dynamic-tools");
  const { isToolInScope } = await import("../marketplace/connector-lifecycle");
  return installs.flatMap(install => {
    const { connector } = install;
    const profile = install.profile && install.profile !== "default" ? install.id : undefined;
    const manifest = Array.isArray(install.cachedToolsManifest) ? install.cachedToolsManifest as unknown as McpTool[] : [];
    return manifest.flatMap(tool => {
      const name = makeConnectorToolName(connector.slug, tool.name, profile);
      if (!listed.has(name) || !isToolInScope(install.scopes, tool.name)) return [];
      return [{ name, title: connector.name, profile: profile ? install.profile : null, description: tool.description ?? "", server: endpoint(connector.mcpServerUrl) ?? "unreadable",
        parameters: tool.inputSchema ?? null,
        digest: digest({ tool, install: install.id, profile: install.profile, account: install.accountRevision, connector: connector.id,
          slug: connector.slug, title: connector.name, url: connector.mcpServerUrl }) }];
    });
  });
}

/**
 * The connector tools of a signed step: only what is still exactly as it was signed. It is looked at again at every
 * call, on the very row the call is sent with, so a connector that is edited or moved to another address
 * while the step works is not reached. A tool that is
 * pinned to the run (MCP_RUN_AUTHORITY) keeps its own check of the source before every dispatch.
 */
export async function keepSignedConnectors(tools: readonly ToolDefinition[], tenantId: string, signed: readonly SignedConnector[]): Promise<ToolDefinition[]> {
  if (tools.length === 0) return [];
  const { boundRunTool } = await import("../marketplace/tool-authority");
  const { withInstallCheck } = await import("../marketplace/dynamic-tools");
  const { prisma } = await import("../../lib/db");
  const matches = (now: readonly SignedConnector[], name: string) => {
    const [was, is] = [signed, now].map(list => list.filter(c => c.name === name));
    return was.length === 1 && is.length === 1 && was[0].digest === is[0].digest;
  };
  const unchanged = async (names: string[]) => {
    const now = await runWithTenant(tenantId, () => loadConnectors(prisma, tenantId, names));
    return new Set(names.filter(name => matches(now, name)));
  };
  // The tool was listed a moment before this look: what the model would read of it must be the signed text too.
  const reads = (t: ToolDefinition) => signed.some(c => c.name === t.name && c.title === t.remote?.connectorName && c.description === (t.remote.description ?? "") &&
    digest(t.inputSchema) === digest(c.parameters ?? { type: "object", properties: {} }));
  const same = await unchanged(tools.map(t => t.name));
  return tools.filter(t => same.has(t.name) && reads(t)).map(tool => boundRunTool(tool) ? tool : { ...tool, handler: async (...args) => {
    const refused = `Connector tool "${tool.name}" changed after the reviewers signed this step; the action was not run`;
    return withInstallCheck(async install => matches(await connectorsOf([install], new Set([tool.name])), tool.name) ? null : refused, () => tool.handler(...args));
  } });
}

/** Refuses a model loop that is not one of the signed ones. `serving`: how the loop is about to run. */
export function requireSignedModels(signed: SignedModels, serving: { localEngine: true } | { forced: true } | { chain: readonly ProviderChainLink[]; member?: { provider: string } }) {
  const ok = "localEngine" in serving ? signed.localEngine : "chain" in serving && !signed.localEngine &&
    digest(signedProviders(serving.chain)) === digest(signed.providers) && (!serving.member || !!signed.ownerKeys?.includes(serving.member.provider));
  if (!ok) throw new Error("The model settings changed after the reviewers signed this step; it was not run. Start a new run.");
}
