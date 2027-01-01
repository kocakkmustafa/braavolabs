import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import { storedToolNames } from "../pipeline/stored-tools";
import { stepAgent } from "../pipeline/step-agent";
import { lockMembership } from "./access";

const id = z.string().trim().min(1).max(200);
const input = z.strictObject({ companyId: id, runId: id.optional() });
type Actor = { tenantId: string; userId: string };
type Ask = { origin: "store_memory" | "generate_brand_voice" | "generate_icp" | "handoff"; type: "SEMANTIC" | "EPISODIC" | "PROCEDURAL" };

const TOOL_ASKS: Ask[] = [
  { origin: "store_memory", type: "SEMANTIC" }, { origin: "store_memory", type: "EPISODIC" }, { origin: "store_memory", type: "PROCEDURAL" },
  { origin: "generate_brand_voice", type: "SEMANTIC" }, { origin: "generate_icp", type: "SEMANTIC" },
];

/** What this run could keep, by the tools of the agents its steps name; a team run can call every agent of the company. */
async function runAsks(tx: Prisma.TransactionClient, actor: Actor, companyId: string, runId: string): Promise<Ask[]> {
  try {
    await lockMembership(tx, actor, companyId, runId);
  } catch (err) {
    // A run nobody of the company started, somebody else's or a finished one: there is nothing to ask.
    if (err instanceof AppError && err.statusCode === 404) return [];
    throw err;
  }
  const run = await tx.run.findFirstOrThrow({
    where: { id: runId, tenantId: actor.tenantId, workspaceId: companyId },
    select: { status: true, pipeline: { select: { pipelineType: true, steps: true, company: { select: { agents: { select: { name: true, role: true, tools: true }, orderBy: { id: "asc" } } } } } } },
  });
  // Only the note of a hand-over is left to a run that failed.
  if (run.status === "FAILED") return [{ origin: "handoff", type: "EPISODIC" }];
  const { pipelineType, steps, company: { agents } } = run.pipeline;
  const named = pipelineType === "HIERARCHICAL" || !Array.isArray(steps) ? agents
    : steps.map(step => typeof (step as { agentRole?: unknown } | null)?.agentRole === "string" ? stepAgent(agents, (step as { agentRole: string }).agentRole) : undefined);
  const tools = new Set(named.flatMap(agent => storedToolNames(agent?.tools) ?? []));
  return TOOL_ASKS.filter(ask => tools.has(ask.origin));
}

/**
 * What a client may show of a company's memory (agent-memory.md): one answer, so that no screen guesses from a refusal.
 * It grants nothing. Each route asks for its own switch, role and membership again.
 */
export async function memoryOptions(actor: Actor, query: unknown) {
  const { companyId, runId } = input.parse(query);
  if (!actor.tenantId || !actor.userId || currentTenantId() !== actor.tenantId) throw new AppError(404, "Memory unavailable");
  return tenantTx(async tx => {
    const member = await lockMembership(tx, actor, companyId);
    const admin = member.tenantRole === "OWNER" || member.tenantRole === "ADMIN";
    const owner = admin && member.role === "OWNER";
    const read = process.env.MEMORY_SAVED_READ === "true";
    const review = admin && process.env.MEMORY_CONSENT === "true";
    const edit = owner && read && review && process.env.MEMORY_SAVED_EDIT === "true";
    const capture = owner && process.env.MEMORY_CAPTURE_ASK === "true";
    return {
      version: "memory-options.v1", companyId, read, review, edit, capture,
      roles: owner && read && process.env.MEMORY_ROLE_LIMIT === "true",
      recovery: edit && process.env.MEMORY_EDIT_RECOVERY === "true",
      asks: capture && runId ? await runAsks(tx, actor, companyId, runId) : [],
    };
  });
}
