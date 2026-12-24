import type { Prisma } from "@prisma/client";
import { SPEND_ACTION, sumRecordedSpend } from "../approval/paid-spend";
import { readRunCoverage, readRunEntries, OWN_ENDPOINT_ACTION, UNPRICED_ACTION, type Held, type RunCoverage } from "./receipt-coverage";
import { compareUnits, readMatchInput, matchReceipts, toMicros, type Charge, type RunMatch, type Step } from "./receipt-match";

// GOZ-04 (BRA-394) / MAL-03 (BRA-392): why a finished run's recorded cost is not
// its receipts, unit by unit (a step, or the manager), and model by model against
// the second record `run_model_costs`. A paid tool and a call without a known
// price have their own ledger row: that cost is expected outside the receipts.
// What no row explains is a recording gap. Added beside `match`; its fields and
// four statuses are unchanged for older clients. See receipt-match.md.
const MODEL_READ_CAP = 1000;

type Tx = Prisma.TransactionClient;
type Entry = { id: string; action: string; details: unknown };
export type ModelCharge = Charge & { model: string };
export type ModelCost = { stepId: string | null; model: string; costUsd: unknown };
export type ModelLine = {
  model: string;
  settledMicroUsd: string;
  recordedMicroUsd: string | null;
  outsideMicroUsd: string | null;
  shortMicroUsd: string | null;
};
export type RunCauses = {
  version: "run-receipt-causes.v1";
  /** none: nothing to explain. expected: all of it is paid tools or unpriced calls. unknown: cannot be told apart. */
  status: "none" | "expected" | "unexplained" | "unknown";
  toolMicroUsd: string | null;
  unpricedMicroUsd: string | null;
  unexplainedMicroUsd: string | null;
  /** The per-model comparison. unknown: some cost was recorded without its model (a run from before the record). */
  modelStatus: "matched" | "differs" | "unknown";
  agents: { agentId: string; models: ModelLine[]; otherMicroUsd: string | null }[];
  /** Two figures for the manager: its own calls as recorded, and the run cost its workers do not record. */
  manager: { agentId: string; ownMicroUsd: string | null; runLevelMicroUsd: string } | null;
};

const text = (v: bigint | null) => (v === null ? null : v.toString());
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const abs = (v: bigint) => (v < 0n ? -v : v);

/**
 * Pure part. Null unless the run was compared (finished, every hold closed,
 * readable). `outside` is the recorded cost beyond receipts at the finest level
 * known, never netted between steps or models. One exception: run cost on no
 * step, beside a step that records less than its receipts, can be that step's
 * own lost row write (the run total is written apart from it). It is read so
 * only when the step's model rows equal its receipts; without that proof
 * `outside` is null (not known) unless more than the whole shortfall is left.
 * Cost on no model beside a model short of its receipts can be that model's own
 * lost row: that part is not counted as outside, nor ever read as covered.
 * In a conflict (an agent was deleted) the cost is still compared by step, but
 * no cause is given: causes name agents.
 */
export function explainReceipts(
  match: RunMatch,
  charges: readonly ModelCharge[],
  steps: readonly Step[],
  run: { costUsd: unknown; pipeline: { pipelineType: string; managerAgentId: string | null } },
  record: { models: readonly ModelCost[] | null; entries: readonly Entry[] },
  scope: { tenantId: string; runId: string },
): { causes: RunCauses | null; outside: bigint | null } | null {
  if (match.status === "pending") return null;
  const known = new Set(steps.map((s) => s.id));
  // A receipt whose step is gone has nothing to stand against.
  if (charges.some((c) => c.state === "settled" && !known.has(c.stepId))) return null;
  const settledByStep = new Map<string, bigint>();
  for (const c of charges) if (c.state === "settled" && c.actual !== null) {
    settledByStep.set(c.stepId, (settledByStep.get(c.stepId) ?? 0n) + c.actual);
  }
  const compared = compareUnits(steps, settledByStep, run);
  if (!compared) return null;

  // Ledger rows by step. A row that names no step of this run stays unplaced.
  const stepOf = (details: unknown) => {
    const id = (details as { runStepId?: unknown } | null)?.runStepId;
    return typeof id === "string" && known.has(id) ? id : null;
  };
  const toolRows = new Map<string | null, Entry[]>();
  const toolStep = new Map<string, string | null>();
  const unpriced = new Map<string | null, { calls: number; unseen: boolean; models: Set<string> }>();
  let unseen = false; // a call that left no cost anywhere: nothing says what it cost
  for (const e of record.entries) {
    if (e.action === SPEND_ACTION.reserve) toolStep.set(e.id, stepOf(e.details));
    // The tenant's own endpoint always records cost 0, so it can never stand behind a gap.
    if (e.action === OWN_ENDPOINT_ACTION) unseen = true;
    if (e.action !== UNPRICED_ACTION) continue;
    const at = stepOf(e.details);
    const found = unpriced.get(at) ?? { calls: 0, unseen: false, models: new Set<string>() };
    const model = (e.details as { model?: unknown } | null)?.model;
    found.calls++;
    const { inputTokens, outputTokens } = (e.details ?? {}) as { inputTokens?: unknown; outputTokens?: unknown };
    if (typeof model === "string") found.models.add(model);
    // Without its usage a call left no estimate, whatever else its model cost.
    if (typeof model !== "string" || typeof inputTokens !== "number" || typeof outputTokens !== "number") found.unseen = true;
    unpriced.set(at, found);
  }
  for (const e of record.entries) {
    if (e.action !== SPEND_ACTION.reserve && e.action !== SPEND_ACTION.adjust) continue;
    const spendId = e.action === SPEND_ACTION.reserve ? e.id : (e.details as { spendId?: unknown } | null)?.spendId;
    if (typeof spendId !== "string" || !toolStep.has(spendId)) continue;
    const at = toolStep.get(spendId)!;
    toolRows.set(at, [...(toolRows.get(at) ?? []), e]);
  }
  let toolsReadable = true;
  const toolSum = (at: string | null) => {
    const { micros } = sumRecordedSpend(toolRows.get(at) ?? [], scope);
    if (micros === Number.MAX_SAFE_INTEGER) toolsReadable = false;
    return BigInt(micros);
  };

  const recorded = new Map<string | null, Map<string, bigint>>();
  let modelsReadable = record.models !== null;
  for (const r of record.models ?? []) {
    const cost = toMicros(r.costUsd);
    if (cost === null) { modelsReadable = false; continue; }
    const at = recorded.get(r.stepId) ?? new Map<string, bigint>();
    at.set(r.model, (at.get(r.model) ?? 0n) + cost);
    recorded.set(r.stepId, at);
  }

  type Line = { settled: bigint; recorded: bigint; outside: bigint; short: bigint };
  const agents = new Map<string, { models: Map<string, Line>; other: bigint | null; known: boolean }>();
  let tools = 0n;
  let unpricedCost: bigint | null = 0n;
  let unexplained: bigint | null = 0n;
  let modelsDiffer = false;
  let modelsUnknown = !modelsReadable;
  let fine = 0n;
  let loose = compared.unassigned; // run cost on no unit
  let short = 0n; // receipts beyond what their unit recorded
  let proven = 0n; // the part of `short` whose unit has every receipt in its model rows
  let blind = false; // the manager's own calls are not known per model
  let ghost = 0n; // cost of a model without receipts whose step row write was lost: it stands in `loose` too
  let doubt = 0n; // cost on no model that can be a short model's own lost row
  let lostOnStep = 0n; // the same lost step write, once as the step's gap
  let lostOnRun = 0n; // and once as run cost on no step
  let manager: RunCauses["manager"] = null;
  const explain = (gap: bigint) => { if (unexplained !== null) unexplained += gap; };

  for (const unit of compared.units) {
    const places: (string | null)[] = unit.manager ? [null, ...unit.stepIds] : unit.stepIds;
    const rows = new Map<string, bigint>();
    if (modelsReadable) for (const at of places) for (const [model, cost] of recorded.get(at) ?? []) {
      rows.set(model, (rows.get(model) ?? 0n) + cost);
    }
    const paid = new Map<string, bigint>();
    for (const c of charges) if (c.state === "settled" && c.actual !== null && unit.stepIds.includes(c.stepId)) {
      paid.set(c.model, (paid.get(c.model) ?? 0n) + c.actual);
    }
    let tool = 0n;
    let calls = 0;
    const open = new Set<string>();
    for (const id of unit.stepIds) {
      tool += toolSum(id);
      calls += unpriced.get(id)?.calls ?? 0;
      for (const m of unpriced.get(id)?.models ?? []) open.add(m);
      if (unpriced.get(id)?.unseen) unseen = true;
    }
    // Its estimate would stand on its model beyond that model's receipts.
    if ([...open].some((m) => (rows.get(m) ?? 0n) <= (paid.get(m) ?? 0n))) unseen = true;
    tools += tool;
    const missing = max(0n, unit.paid - unit.cost);
    short += missing;
    if (rows.size === paid.size && [...paid].every(([model, amount]) => rows.get(model) === amount)) proven += missing;
    const own = [...rows.values()].reduce((n, v) => n + v, 0n);
    if (unit.manager && unit.agentId !== null) {
      manager = { agentId: unit.agentId, ownMicroUsd: rows.size ? own.toString() : null, runLevelMicroUsd: unit.cost.toString() };
    }
    // Nothing was called on a model: there is no split to know.
    const plain = unit.paid === 0n && calls === 0 && rows.size === 0;
    const split = rows.size > 0 || (plain && unit.cost === tool);
    const agent = unit.agentId === null || (unit.cost === 0n && unit.paid === 0n && rows.size === 0) ? undefined
      : agents.get(unit.agentId) ?? { models: new Map<string, Line>(), other: 0n, known: true };
    if (agent && unit.agentId !== null) agents.set(unit.agentId, agent);
    const line = (model: string) => {
      const found = agent?.models.get(model) ?? { settled: 0n, recorded: 0n, outside: 0n, short: 0n };
      agent?.models.set(model, found);
      return found;
    };
    for (const [model, amount] of paid) line(model).settled += amount;

    if (!split) {
      modelsUnknown = true;
      if (agent) { agent.known = false; agent.other = null; }
      // As below: for the manager this is run cost on no unit, which can be a worker's own lost step write.
      // Without its record it can as well be a call of its own, so an equal shortfall proves nothing.
      if (unit.manager) { loose += max(0n, unit.cost - unit.paid); blind = true; }
      else fine += max(0n, unit.cost - unit.paid);
      const rest = unit.cost - unit.paid - tool;
      if (calls === 0) {
        explain(abs(rest));
        if (unit.manager) lostOnRun += max(0n, rest);
        else lostOnStep += max(0n, -rest);
      } else if (rest < 0n) {
        explain(-rest);
        if (!unit.manager) lostOnStep -= rest;
      }
      else { unpricedCost = null; unexplained = null; }
      continue;
    }
    let over = 0n;
    let under = 0n;
    let beyond = 0n;
    for (const model of new Set([...rows.keys(), ...paid.keys()])) {
      const cost = rows.get(model) ?? 0n;
      const gap = cost - (paid.get(model) ?? 0n);
      const l = line(model);
      l.recorded += cost;
      if (gap === 0n) continue;
      modelsDiffer = true;
      if (gap < 0n) { l.short -= gap; under -= gap; continue; }
      l.outside += gap;
      beyond += gap;
      if (!open.has(model)) over += gap;
      else if (unpricedCost !== null) unpricedCost += gap;
    }
    const other = unit.cost - own;
    if (agent && agent.other !== null) agent.other += max(0n, other);
    // For the manager, run cost beyond its own calls is run cost on no unit.
    if (unit.manager) { loose += max(0n, other); fine += beyond; }
    else fine += max(beyond + max(0n, other), max(0n, unit.cost - unit.paid));
    // An unpriced call has a sub-micro estimate; each one can round by one micro.
    let gap = other - tool;
    if (abs(gap) <= BigInt(calls)) gap = 0n;
    if (!unit.manager) ghost += max(0n, min(beyond, own - unit.cost));
    doubt += min(max(0n, gap), under);
    const before = max(over, under);
    if (gap > 0n) over += gap;
    else under -= gap;
    if (gap !== 0n) modelsDiffer = true;
    // The same missing write shows on both sides (a model short, cost without a model): one amount, not two.
    explain(max(over, under));
    if (unit.manager && gap > 0n) lostOnRun += max(over, under) - before;
    if (!unit.manager && gap < 0n) lostOnStep += max(over, under) - before;
  }
  // Run cost on no step and no manager; a tool or unpriced row without a step may belong to it.
  const stray = toolSum(null);
  tools += stray;
  if (unpriced.has(null)) { unpricedCost = null; unexplained = null; }
  const adrift = abs(compared.unassigned - stray) + compared.stepsOverRun;
  explain(adrift);
  lostOnRun += max(0n, compared.unassigned - stray);
  explain(-min(lostOnStep, lostOnRun)); // one lost write, one amount
  if (adrift > 0n && !modelsUnknown) modelsDiffer = true; // cost, or its absence, on no model
  // A known gap stays "unexplained"; without one, a call of unknown cost is never "nothing to explain".
  if (unseen && unexplained === 0n) { unpricedCost = null; unexplained = null; }
  if (!toolsReadable) unexplained = null;
  if (unseen) modelsUnknown = true; // a call that no model's figure shows

  const status = unexplained === null ? "unknown"
    : unexplained > 0n ? "unexplained"
      : tools > 0n || unpricedCost !== 0n ? "expected" : "none";
  // Where the figures leave a choice the lower one is taken ("at least"), and null instead of a zero without proof.
  const rest = short === 0n || loose === 0n ? loose
    : loose > short || (loose === short && proven === short && !blind) ? loose - short : null;
  const least = rest === null ? null : fine + rest - min(rest, ghost);
  const outside = least === null || doubt === 0n ? least : least > doubt ? least - doubt : null;
  return {
    outside,
    causes: match.status === "conflict" ? null : {
      version: "run-receipt-causes.v1",
      status,
      toolMicroUsd: toolsReadable ? tools.toString() : null,
      unpricedMicroUsd: text(unpricedCost),
      unexplainedMicroUsd: text(unexplained),
      modelStatus: modelsDiffer ? "differs" : modelsUnknown ? "unknown" : "matched",
      agents: [...agents].sort(([a], [b]) => (a < b ? -1 : 1)).map(([agentId, a]) => ({
        agentId,
        models: [...a.models].sort(([x], [y]) => (x < y ? -1 : 1)).map(([model, l]) => ({
          model,
          settledMicroUsd: l.settled.toString(),
          recordedMicroUsd: a.known ? l.recorded.toString() : null,
          outsideMicroUsd: a.known ? l.outside.toString() : null,
          shortMicroUsd: a.known ? l.short.toString() : null,
        })),
        otherMicroUsd: text(a.other),
      })),
      manager,
    },
  };
}

/** Coverage, match and causes of one run, all read in the caller's repeatable-read transaction. */
export async function readRunRecord(tx: Tx, tenantId: string, runId: string, held: Held, charges: readonly ModelCharge[]): Promise<{
  coverage: RunCoverage | null; match: RunMatch | null; causes: RunCauses | null;
}> {
  const entries = await readRunEntries(tx, tenantId, runId);
  const input = await readMatchInput(tx, tenantId, runId);
  const match = input && matchReceipts(charges, input.steps, input.run);
  let explained: ReturnType<typeof explainReceipts> = null;
  if (input && match && entries) {
    const rows = await tx.runModelCost.findMany({
      where: { tenantId, runId }, select: { stepId: true, model: true, costUsd: true }, orderBy: { id: "asc" }, take: MODEL_READ_CAP + 1,
    });
    explained = explainReceipts(match, charges, input.steps, input.run,
      { models: rows.length > MODEL_READ_CAP ? null : rows, entries }, { tenantId, runId });
  }
  const coverage = entries && await readRunCoverage(tx, tenantId, runId, held, entries, explained?.outside ?? null);
  return { coverage, match, causes: explained?.causes ?? null };
}
