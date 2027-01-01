import type { MemoryItem, Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { logger } from "../../lib/logger";
import { runWithToolCallContext } from "../../lib/tool-call-context";
import { fenceForeignData } from "../pipeline/foreign-data";
import { withMemoryTool, type MemoryShare } from "./access";
import { markUsed } from "./use-count";

const ITEMS = 10;
const CHARACTERS = 6_000;
/** Above this an item never comes by itself. The screens of the web say so at the item (packages/ui/lib/agent-memory/shape.ts). */
export const LONGEST = 10_000;

type Step = { tenantId: string; companyId: string; runId: string; runStepId: string };

/** Never used comes first, then the longest unused, so that every item gets its turn. Both halves read the one index backwards. */
export async function nextInTurn(tx: Prisma.TransactionClient, share: MemoryShare) {
  const found: Pick<MemoryItem, "id" | "companyId" | "type" | "content" | "updatedAt">[] = [];
  for (const lastUsedAt of [null, { not: null }]) {
    // One page is enough, unless items above LONGEST stand in it: they take no place.
    for (let skip = 0, seen = ITEMS; seen === ITEMS && found.length < ITEMS; skip += ITEMS) {
      const page = await tx.memoryItem.findMany({
        where: { ...share, status: "APPROVED", lastUsedAt },
        orderBy: [{ lastUsedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        skip, take: ITEMS,
        select: { id: true, companyId: true, type: true, content: true, updatedAt: true },
      });
      // Another step can use an item between two reads; it then stands in the second half too.
      found.push(...page.filter(({ id, content }) => content.length <= LONGEST && !found.some(one => one.id === id)));
      seen = page.length;
    }
  }
  return found.slice(0, ITEMS);
}

/**
 * SOH-06: what the company remembers, as a note for the prompt of a step that starts (agent-memory.md). Off unless
 * MEMORY_IN_PROMPT is "true". The rights are the ones of the agent's own recall_memory call in this very step: a run a member
 * started, a member still in the company, an agent that lists the tool, the share of its role. Only approved items, never cut: the first in turn
 * always goes, a long one alone, and one that does not fit any more is first in one of the next steps. Without memory the step runs as before, so nothing here can stop it.
 */
export async function savedMemoryNote({ tenantId, companyId, runId, runStepId }: Step): Promise<string> {
  if (process.env.MEMORY_IN_PROMPT !== "true") return "";
  try {
    return await runWithToolCallContext({ tenantId, companyId, runId, runStepId }, () =>
      withMemoryTool(companyId, "recall_memory", async (tx, _tenant, share) => {
        const inTurn = await nextInTurn(tx, share);
        let left = CHARACTERS;
        const items = inTurn.filter(({ content }, n) => (n === 0 || content.length <= left) && ((left -= content.length), true));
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
