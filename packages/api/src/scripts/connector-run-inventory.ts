/**
 * Before MCP_RUN_AUTHORITY goes ON: which schedules, webhooks and open runs use connector tools and go without them from then
 * on. A connector tool is given only to a run that a person starts, under a permission issued for that person (mcp-issuer.md).
 *
 *   node dist/scripts/connector-run-inventory.js                    # dry run: prints the plan, no connection
 *   node dist/scripts/connector-run-inventory.js --execute [--json]
 *
 * Read only, always, by the read-only session of ent-07-intake-inventory.ts (same connection variables, same role advice).
 * Output: ids, kinds and counts. Never a name, a tool, a schedule text, an input or a credential.
 */
import type { PrismaClient } from "@prisma/client";
import { makeConnectorToolName } from "../modules/marketplace/dynamic-tools";
import { stepAgent } from "../modules/pipeline/step-agent";
import { InventoryError, pickUrl, readOnlyClient, readOnlyUrl, safeErrorMessage } from "./ent-07-intake-inventory";

const BATCH = 200;
/** Runs that can still work on a step. */
const OPEN = ["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL"] as const;

type Install = { id: string; tenantId: string; profile: string; cachedToolsManifest: unknown; connector: { slug: string; authMethod: string } };
type Agent = { role: string; name: string; tools: unknown };
export type Finding = {
  tenantId: string; companyId: string; pipelineId: string; trigger: string;
  /** Switched on now. A webhook or a schedule that is off can be switched on later. */
  enabled: boolean;
  /** Connector tools its steps use, and how many of them belong to a connector signed in with an account (OAuth). */
  tools: number; signedIn: number;
  /** Runs that began already: they never get a permission. */
  openRuns: number;
};

/** The connector tools a workspace has now, by the name an agent lists: true = signed in with an account. */
export function connectorTools(installs: readonly Install[]): Map<string, boolean> {
  const tools = new Map<string, boolean>();
  for (const install of installs) {
    if (!Array.isArray(install.cachedToolsManifest)) continue;
    for (const tool of install.cachedToolsManifest as Array<{ name?: unknown } | null>) {
      if (typeof tool?.name !== "string") continue;
      tools.set(makeConnectorToolName(install.connector.slug, tool.name, install.profile === "default" ? undefined : install.id),
        install.connector.authMethod === "OAUTH2");
    }
  }
  return tools;
}

/** The connector tools the steps of a pipeline use. A manager run has none, with the switch or without it. */
export function usedTools(pipeline: { pipelineType: string; steps: unknown }, agents: Agent[], tools: Map<string, boolean>): string[] {
  if (pipeline.pipelineType !== "SEQUENTIAL" || !Array.isArray(pipeline.steps)) return [];
  const used = new Set<string>();
  for (const step of pipeline.steps as Array<{ agentRole?: unknown } | null>) {
    if (typeof step?.agentRole !== "string" || !step.agentRole) continue;
    const listed = stepAgent(agents, step.agentRole)?.tools;
    if (Array.isArray(listed)) for (const name of listed) if (typeof name === "string" && tools.has(name)) used.add(name);
  }
  return [...used];
}

export async function inventory(client: PrismaClient) {
  const found: Finding[] = [];
  let pipelines = 0;
  // Started by a person: each run needs a permission of that person, and a tool of a signed-in connector is never given.
  let byHand = 0;
  let byHandSignedIn = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await client.pipeline.findMany({
      select: { id: true, trigger: true, enabled: true, pipelineType: true, steps: true, companyId: true,
        company: { select: { tenantId: true, agents: { select: { role: true, name: true, tools: true }, orderBy: { id: "asc" } } } } },
      orderBy: { id: "asc" }, take: BATCH, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    pipelines += page.length;
    const installs = page.length === 0 ? [] : await client.tenantConnector.findMany({
      where: { tenantId: { in: [...new Set(page.map(p => p.company.tenantId))] }, isEnabled: true, revokedAt: null },
      select: { id: true, tenantId: true, profile: true, cachedToolsManifest: true, connector: { select: { slug: true, authMethod: true } } },
    });
    const uses = page.flatMap(p => {
      const tools = connectorTools(installs.filter(i => i.tenantId === p.company.tenantId));
      const used = usedTools(p, p.company.agents, tools);
      return used.length > 0 ? [{ p, used, tools }] : [];
    });
    const open = uses.length === 0 ? [] : await client.run.groupBy({
      by: ["pipelineId"], where: { pipelineId: { in: uses.map(u => u.p.id) }, status: { in: [...OPEN] }, mcpActor: null }, _count: { _all: true },
    });
    for (const { p, used, tools } of uses) {
      const openRuns = open.find(o => o.pipelineId === p.id)?._count._all ?? 0;
      if (p.trigger === "MANUAL") {
        byHand += 1;
        if (used.some(name => tools.get(name))) byHandSignedIn += 1;
        if (openRuns === 0) continue;
      }
      found.push({ tenantId: p.company.tenantId, companyId: p.companyId, pipelineId: p.id, trigger: p.trigger, enabled: p.enabled,
        tools: used.length, signedIn: used.filter(name => tools.get(name)).length, openRuns });
    }
    if (page.length < BATCH) break;
    cursor = page[page.length - 1].id;
  }
  const alone = found.filter(f => f.trigger !== "MANUAL");
  return { found, summary: {
    pipelinesRead: pipelines, unattendedOn: alone.filter(f => f.enabled).length, unattendedOff: alone.filter(f => !f.enabled).length,
    openRuns: found.reduce((sum, f) => sum + f.openRuns, 0), workspaces: new Set(found.map(f => f.companyId)).size,
    byHand, byHandSignedIn,
  } };
}

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const unknown = argv.find(a => !["--execute", "--dry-run", "--json"].includes(a));
  if (unknown) throw new InventoryError(`Unknown argument: ${unknown}`);
  const { name, url } = pickUrl(env);
  if (!argv.includes("--execute") || argv.includes("--dry-run")) {
    readOnlyUrl(url);
    return [
      "Connector run inventory · DRY RUN (nothing connected, nothing read)",
      `would connect with ${name} (value not shown), session option default_transaction_read_only=on`,
      "would read: pipelines and their steps, the tool lists of agents, installed connectors (no credentials), the number of open runs",
      "would print: ids, kinds and counts; no names",
      "run again with --execute to read",
      "",
    ].join("\n");
  }
  const client = readOnlyClient(url);
  try {
    const result = await inventory(client);
    if (argv.includes("--json")) return JSON.stringify({ connection: name, ...result }) + "\n";
    const { summary: s, found } = result;
    return [
      `connection ${name} · pipelines read ${s.pipelinesRead} · companies concerned ${s.workspaces}`,
      `go without connector tools once MCP_RUN_AUTHORITY is on: ${s.unattendedOn} schedules/webhooks that are on, ${s.unattendedOff} that are off, ${s.openRuns} open runs`,
      `started by a person: ${s.byHand} pipelines use connector tools and need a permission of that person for every run; ${s.byHandSignedIn} of them use a connector signed in with an account, whose tools are not given`,
      ...found.map(f => `${f.trigger} ${f.enabled ? "on" : "off"} · company ${f.companyId} · pipeline ${f.pipelineId} · tools ${f.tools} (signed in with an account ${f.signedIn}) · open runs ${f.openRuns}`),
      "",
    ].join("\n");
  } finally {
    await client.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((out) => { process.stdout.write(out); process.exit(0); })
    .catch((error: unknown) => {
      process.stderr.write(`connector-run-inventory failed: ${safeErrorMessage(error)}\n`);
      process.exit(1);
    });
}
