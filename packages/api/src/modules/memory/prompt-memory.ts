import { AppError } from "../../middleware/error";
import { logger } from "../../lib/logger";
import { runWithToolCallContext } from "../../lib/tool-call-context";
import { fenceForeignData } from "../pipeline/foreign-data";
import { withMemoryTool } from "./access";
import { markUsed } from "./use-count";

const ITEMS = 10;
const CHARACTERS = 6_000;

type Step = { tenantId: string; companyId: string; runId: string; runStepId: string };

/**
 * SOH-06: what the company remembers, as a note for the prompt of a step that starts (agent-memory.md). Off unless
 * MEMORY_IN_PROMPT is "true". The rights are the ones of the agent's own recall_memory call in this very step: a run a member
 * started, a member still in the company, an agent that lists the tool. Only approved items; an item that does not fit is left
 * out whole. Without memory the step runs as before, so nothing here can stop it.
 */
export async function savedMemoryNote({ tenantId, companyId, runId, runStepId }: Step): Promise<string> {
  if (process.env.MEMORY_IN_PROMPT !== "true") return "";
  try {
    return await runWithToolCallContext({ tenantId, companyId, runId, runStepId }, () =>
      withMemoryTool(companyId, "recall_memory", async tx => {
        const found = await tx.memoryItem.findMany({
          where: { companyId, company: { tenantId }, status: "APPROVED" },
          // Never used comes first, so that a new item gets its turn; the index of this query has the same order.
          orderBy: [{ lastUsedAt: "desc" }, { createdAt: "desc" }],
          take: ITEMS,
          select: { id: true, companyId: true, type: true, content: true, updatedAt: true },
        });
        let left = CHARACTERS;
        const items = found.filter(({ content }) => content.length <= left && ((left -= content.length), true));
        if (items.length === 0) return "";
        await markUsed(tx, tenantId, items);
        await tx.activityLog.create({ data: {
          tenantId, actor: "system", action: "memory.used", resource: "run", resourceId: runId,
          details: { stepId: runStepId, companyId, memoryIds: items.map(item => item.id) },
        } });
        return fenceForeignData("Saved memory of this company", items.map(({ type, content }) => ({ type, content })));
      }));
  } catch (err) {
    // "Not found" is the plain answer to a step without the right. Anything else is worth a look.
    if (!(err instanceof AppError && err.statusCode === 404)) logger.warn({ runId, runStepId, err }, "Saved memory not read (the step runs without it)");
    return "";
  }
}
