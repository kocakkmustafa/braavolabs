/** "Export trail" on the page of a run: a file with its steps, costs and decisions. What the tools were given and gave back is not in it. */
import { wholeQuestion } from "./approvalReading";
import { downloadJsonFile } from "./pilot-entry/export";

const pick = (from: unknown, names: readonly string[]) => {
  const row = (from && typeof from === "object" ? from : {}) as Record<string, unknown>;
  return Object.fromEntries(names.filter((name) => row[name] !== undefined).map((name) => [name, row[name]]));
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function runTrail(run: unknown) {
  const all = run as { pipeline?: { name?: unknown; company?: { name?: unknown } | null } | null; steps?: unknown; approvals?: unknown } | null;
  return {
    ...pick(run, ["id", "status", "createdAt", "startedAt", "completedAt", "costUsd", "budgetUsd", "error"]),
    workflow: all?.pipeline?.name ?? null,
    company: all?.pipeline?.company?.name ?? null,
    steps: list(all?.steps).map((step) => ({
      ...pick(step, ["stepIndex", "name", "agentRole", "status", "startedAt", "completedAt", "costUsd", "error", "reasoning"]),
      toolCalls: list((step as { toolCalls?: unknown } | null)?.toolCalls).map((call) => pick(call, ["toolName", "status", "durationMs", "error"])),
    })),
    approvals: list(all?.approvals).map((approval) => {
      const row = (approval ?? {}) as { type?: unknown; description?: string | null; metadata?: unknown };
      // The words of an outside program stay on the approval itself.
      const description = row.type === "OUTSIDE_ASK" ? undefined : wholeQuestion(row);
      return { ...pick(approval, ["type", "status", "createdAt", "decidedAt"]), ...(description ? { description } : {}) };
    }),
  };
}

export function saveRunTrail(run: { id: string }) {
  downloadJsonFile(`run-${run.id.replace(/[^\w-]/g, "")}.json`, JSON.stringify(runTrail(run), null, 2));
}
