/**
 * MAL-12 (BRA-502) — may a run whose result is UNVERIFIED still be saved as a playbook and signed for?
 *
 * The receipt marks every run without a diff, a test and a pull request as UNVERIFIED (run/receipt.ts), also a job that has
 * none by nature, such as a contact list. For a code job that means that the proof is missing, and the run stays refused.
 * For a job that cannot touch code there is nothing a machine could check; there the person who approved the delivery is
 * the check. The result itself stays UNVERIFIED everywhere, and the signed statement says so.
 *
 * Decided only from what the server stored: the tools that the run's agents have, the tools that were called, and that every
 * step ran in the server's own agent loop. A step on an enrolled computer (pipeline/executor.ts) or in the local claude
 * program (agent/claude-local.ts) can do work that leaves no tool call; neither stores a provider, so both refuse. Names,
 * prompts and answers do not count. Everything unknown or mixed is a code job.
 */
import type { Prisma, ToolCallStatus } from "@prisma/client";

/** Built-in tools that cannot change or test code. A connector's tool, or one added later, is not here and so refuses. */
export const NO_CODE_TOOLS: ReadonlySet<string> = new Set([
  "ad_spend", "ask_user", "compare_performance", "consolidate_memories", "content_generate", "content_generate_image_prompt",
  "create_draft", "crm_create_contact", "crm_create_deal", "crm_search_contacts", "crm_update_contact", "crm_update_deal_stage",
  "email_send", "email_send_sequence", "fetch_metrics", "generate_brand_voice", "generate_icp", "generate_image",
  "generate_outreach_pitch", "generate_report", "generate_video", "knowledge_base_search", "make_outbound_call",
  "proposal_generate", "recall_memory", "schedule_content", "social_create_post", "social_get_analytics", "store_memory",
  "text_to_speech", "web_research_deep",
]);
const MAX_ROWS = 500;

export interface MachineCheckFacts {
  /** `tools` of the agent of every step; null for a step whose agent is not known. */
  boundTools: readonly unknown[];
  /** `output` of every step; the agent loop stores the provider it called there. */
  outputs: readonly unknown[];
  /** Names of the tools that were called, in any state. */
  calledTools: readonly string[];
  /** `evidence` of the receipt; null without a receipt. */
  evidence: unknown;
}

/** True only when every fact is known and none of them has to do with code. */
export function nothingToCheck({ boundTools, outputs, calledTools, evidence }: MachineCheckFacts): boolean {
  const harmless = (names: unknown) => Array.isArray(names) && names.every((n) => typeof n === "string" && NO_CODE_TOOLS.has(n));
  const inAgentLoop = (output: unknown) => {
    const provider = (output as { provider?: unknown } | null)?.provider;
    return typeof provider === "string" && provider !== "";
  };
  return boundTools.length > 0 && boundTools.every(harmless) && outputs.length === boundTools.length && outputs.every(inAgentLoop) &&
    calledTools.length > 0 && harmless(calledTools) &&
    // The receipt's `step` items only name the model; any other kind is a diff, a test or a pull request.
    Array.isArray(evidence) && evidence.every((e) => (e as { kind?: unknown } | null)?.kind === "step");
}

/**
 * The different tools a run called, first called first; null when there are more than `max`: a part must not be judged.
 * `groupBy`, because Prisma sends no LIMIT for `distinct` with `take` and reads every call of the run into memory.
 */
export async function toolNamesOfRun(
  tx: Pick<Prisma.TransactionClient, "toolCall">, runId: string, tenantId: string, max: number, status?: ToolCallStatus,
): Promise<string[] | null> {
  const rows = await tx.toolCall.groupBy({
    by: ["toolName"], where: { status, runStep: { run: { id: runId, pipeline: { company: { tenantId } } } } },
    orderBy: [{ _min: { createdAt: "asc" } }, { toolName: "asc" }], take: max + 1,
  });
  return rows.length > max ? null : rows.map((r) => r.toolName);
}

export async function runHasNothingToCheck(
  tx: Pick<Prisma.TransactionClient, "runStep" | "toolCall" | "jobReceipt">, runId: string, tenantId: string,
): Promise<boolean> {
  const run = { id: runId, pipeline: { company: { tenantId } } };
  const steps = await tx.runStep.findMany({ where: { run }, select: { output: true, agent: { select: { tools: true } } }, take: MAX_ROWS + 1 });
  const calledTools = await toolNamesOfRun(tx, runId, tenantId, MAX_ROWS);
  const receipt = await tx.jobReceipt.findFirst({ where: { runId, tenantId }, orderBy: { createdAt: "desc" }, select: { evidence: true } });
  if (steps.length > MAX_ROWS || !calledTools) return false;
  return nothingToCheck({
    boundTools: steps.map((s) => s.agent?.tools ?? null), outputs: steps.map((s) => s.output), calledTools, evidence: receipt?.evidence ?? null,
  });
}
