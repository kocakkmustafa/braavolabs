/** ILK-04: what onboarding says before and after the first run. Pure; every answer of the server may be missing or unreadable. */

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The same choice as `stepAgent` on the server: an exact role or name first, then the loose matches for older steps. */
function stepAgent(agents: Row[], wanted: string): Row | undefined {
  const lower = wanted.toLowerCase();
  const name = (a: Row) => text(a.name).toLowerCase();
  return agents.find((a) => a.role === wanted || a.name === wanted) ??
    agents.find((a) => name(a) === lower) ??
    agents.find((a) => text(a.role).toLowerCase().startsWith(lower) || lower.includes(name(a)));
}

export interface FirstRunOffer {
  workspace: string;
  pipelineId: string;
  pipeline: string;
  /** Names of the agents of this run without an instruction. Advice only: the run can be started all the same. */
  unsaid: string[];
}

/** The oldest pipeline of the workspace that the server can run without somebody's computer; null = nothing to offer. */
export function firstRunOffer(company: unknown): FirstRunOffer | null {
  if (!isRow(company) || company.status !== "ACTIVE" || !text(company.id)) return null;
  const all = rows(company.agents).sort((a, b) => (text(a.id) < text(b.id) ? -1 : 1)); // the order of the server
  const pipeline = rows(company.pipelines)
    .filter((p) => text(p.id) && p.enabled !== false && (p.pipelineType === "HIERARCHICAL" ? text(p.managerAgentId) : rows(p.steps).length))
    .filter((p) => !rows(p.steps).some((s) => isRow(s.config) && s.config.executionHost === "computer"))
    .sort((a, b) => Date.parse(text(a.createdAt)) - Date.parse(text(b.createdAt)))[0];
  if (!pipeline) return null;
  // A manager gives work to everybody else in the workspace.
  const used = pipeline.pipelineType === "HIERARCHICAL" ? all : rows(pipeline.steps).map((s) => text(s.agentRole) && stepAgent(all, text(s.agentRole)));
  return {
    workspace: text(company.name), pipelineId: text(pipeline.id), pipeline: text(pipeline.name),
    unsaid: [...new Set(used)].flatMap((a) => (isRow(a) && typeof a.systemPrompt === "string" && !a.systemPrompt.trim() ? [text(a.name) || text(a.role)] : [])),
  };
}

const ENDED = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

export interface FirstRunSummary {
  status: string;
  ended: boolean;
  /** null = the steps could not be read, or there are none. */
  steps: { done: number; total: number } | null;
  /** null = unknown. Never 0: that is also what a run without a price shows. */
  costUsd: number | null;
  /** A step that ran has no amount of its own, so the total may lack it. */
  costPartial: boolean;
}

/** null = this is not a readable answer about the run that was asked for. */
export function firstRunSummary(run: unknown, runId: string): FirstRunSummary | null {
  if (!isRow(run) || run.id !== runId || !text(run.status)) return null;
  const ended = ENDED.has(text(run.status));
  const written = rows(run.steps);
  // A step that was run again has more than one row, and the server writes a row only when a step starts.
  const indexes = (of: Row[]) => new Set(of.map((s) => s.stepIndex)).size;
  const total = Math.max(isRow(run.pipeline) ? rows(run.pipeline.steps).length : 0, indexes(written));
  const cost = Number(run.costUsd);
  return {
    status: text(run.status), ended,
    steps: Array.isArray(run.steps) && total ? { done: indexes(written.filter((s) => s.status === "COMPLETED")), total } : null,
    // While the run goes on, the recorded amount is not yet its cost.
    costUsd: ended && Number.isFinite(cost) && cost > 0 ? cost : null,
    // A run that was stopped by force can leave a step reading RUNNING: that step ran too.
    costPartial: written.some((s) => (s.status === "COMPLETED" || s.status === "FAILED" || (ended && s.status === "RUNNING")) && !(Number(s.costUsd) > 0)),
  };
}
