import { NEW_AGENT_MODEL } from "../../lib/retired-models";
import { createHash, randomUUID } from "node:crypto";
import type { Agent, Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { filterAgentTools } from "../agent/tool-policy";
import { AGENT_LIMIT_CODE, assertAgentBatchCapacity } from "./agent-capacity";

/**
 * One key saves one agent. A browser may repeat a POST by itself after a lost connection, so the confirm request
 * carries a key made once per draft, and the key is taken in the database, not looked up first.
 *
 * The claim is the "agent.compose" activity row itself: its primary key is derived from tenant, company, person and key,
 * and it is written in the same transaction as the agent. A second arrival at the same moment waits on that primary key
 * until the first commits (then it returns the first agent) or rolls back (then it saves). The row outlives a later
 * edit or delete of the agent, so a late repeat never makes a second one.
 */
interface ComposedFields { name: string; role: string; systemPrompt: string; tools: string[] }
export interface ComposeOnceInput {
  tenantId: string;
  userId: string;
  /** Role of the acting person (from the signed-in session): decides which tools may be assigned. */
  role: string;
  companyId: string;
  key: string;
  /** The draft as the person approved it (before tool filtering): the same key with another draft is refused. */
  approved: ComposedFields;
  /** What is saved, except tools this person may not assign: those are dropped here and recorded as policyDroppedTools. */
  agent: ComposedFields;
  details: Record<string, unknown>;
}
/** `replayed`: this request wrote nothing; `agent` and `details` are those of the first arrival. */
export interface ComposeOnceResult { agent: Agent; replayed: boolean; details: Record<string, unknown> }

export const COMPOSE_KEY_REUSED = "IDEMPOTENCY_KEY_REUSED";
export const COMPOSED_AGENT_GONE = "COMPOSED_AGENT_GONE";

const sha256 = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export async function createComposedAgentOnce(input: ComposeOnceInput): Promise<ComposeOnceResult> {
  const { tenantId, userId, companyId, approved } = input;
  const claimId = `compose_${sha256([tenantId, companyId, userId, input.key])}`;
  const draftHash = sha256([approved.name, approved.role, approved.systemPrompt, approved.tools]);
  const { accepted, dropped } = await filterAgentTools({ tenantId, role: input.role, requested: input.agent.tools, previous: [], where: "company.agent.compose" });
  const details = { ...input.details, ...(dropped.length > 0 ? { policyDroppedTools: dropped } : {}), companyId, draftHash };

  let created: Agent | null;
  try {
    created = await tenantTx(async (tx) => {
      // Before the claim: with the quota flag ON this locks the tenant row, which the claim's foreign key also touches.
      await assertAgentBatchCapacity(tx, tenantId, 1);
      const agentId = randomUUID();
      const claim = await tx.activityLog.createMany({
        data: [{ id: claimId, tenantId, actor: userId, action: "agent.compose", resource: "agent", resourceId: agentId, details: details as Prisma.InputJsonValue }],
        skipDuplicates: true, // ON CONFLICT DO NOTHING: count 0 means the key is already taken
      });
      if (claim.count === 0) return null;
      const { name, role, systemPrompt } = input.agent;
      return tx.agent.create({ data: { id: agentId, companyId, name, role, systemPrompt, tools: accepted, model: NEW_AGENT_MODEL } });
    });
  } catch (err) {
    // The first arrival may have taken the last free place: its repeat gets that agent, not "limit reached".
    if (!(err instanceof AppError) || err.code !== AGENT_LIMIT_CODE) throw err;
    const first = await findFirstArrival(input, claimId, draftHash);
    if (!first) throw err;
    return first;
  }
  if (created) return { agent: created, replayed: false, details };
  const first = await findFirstArrival(input, claimId, draftHash);
  if (!first) throw new Error("compose key is taken but its activity row is not readable");
  return first;
}

async function findFirstArrival(
  { tenantId, userId, companyId }: ComposeOnceInput, claimId: string, draftHash: string,
): Promise<ComposeOnceResult | null> {
  const claim = await prisma.activityLog.findFirst({ where: { id: claimId, tenantId, actor: userId, action: "agent.compose" } });
  if (!claim) return null;
  const details = (claim.details ?? {}) as Record<string, unknown>;
  if (details.draftHash !== draftHash) {
    throw new AppError(409, "This key was already used for another draft; make a new draft.", undefined, COMPOSE_KEY_REUSED);
  }
  const agent = await prisma.agent.findFirst({ where: { id: claim.resourceId ?? "", companyId, company: { tenantId } } });
  if (!agent) throw new AppError(409, "The agent of this draft was created and is no longer there; make a new draft.", undefined, COMPOSED_AGENT_GONE);
  return { agent, replayed: true, details };
}
