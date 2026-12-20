import { jobCostByAgent } from "./report";

type Membership = {
  sessionId: string;
  companyId: string;
  revision: number;
  closed: boolean;
  runIds: readonly string[];
  complete: false;
};
type Receipt = {
  tenantId: string;
  companyId: string;
  projectId: string;
  runId: string;
  callId: string;
  model: string;
  agentId: string;
  state: string;
  actual: bigint | null;
};

// Only the server's repeatable-read membership and its receipts may enter
// here. Closing membership does not certify billing coverage.
export function projectWorkSession(
  tenantId: string,
  anchor: string,
  membership: Membership,
  runs: readonly { id: string; pipelineId: string }[],
  receipts: readonly Receipt[],
) {
  const { sessionId, companyId, revision, closed, runIds } = membership;
  const members = new Set(runIds);
  if (
    !tenantId ||
    !anchor ||
    !sessionId ||
    !companyId ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof closed !== "boolean" ||
    membership.complete !== false ||
    !members.has(anchor) ||
    members.size !== runIds.length ||
    runs.length !== members.size
  )
    return null;
  const groups = new Map<string, { project: string; rows: Receipt[] }>();
  for (const run of runs) {
    if (!run.id || !run.pipelineId || !members.has(run.id) || groups.has(run.id)) return null;
    groups.set(run.id, { project: run.pipelineId, rows: [] });
  }
  const seen = new Set<string>();
  for (const row of receipts) {
    const group = groups.get(row.runId);
    if (
      !group ||
      row.projectId !== group.project ||
      row.tenantId !== tenantId ||
      row.companyId !== companyId ||
      !row.callId ||
      seen.has(row.callId)
    )
      return null;
    seen.add(row.callId);
    group.rows.push(row);
  }
  const jobs = [];
  for (const [runId, group] of groups) {
    const job = receiptSubtotal(tenantId, runId, group.rows);
    if (!job) return null;
    jobs.push(job);
  }
  return {
    version: "work-session-usage.v1",
    operation: "replace",
    sessionId,
    revision,
    closed,
    complete: false,
    status: "unknown",
    totalMicroUsd: null,
    tokens: null,
    jobs,
  } as const;
}

// The anchor belongs to one immutable session. A null read clears cached
// data without resetting ordering, even across a temporary loss of access.
// Reads are serialized by the caller, so at an unchanged membership revision a
// changed body (a late settlement, new coverage) is newer and replaces the old.
export function sessionChanges<V extends NonNullable<ReturnType<typeof projectWorkSession>>>() {
  let highest = -1;
  let cleared = false;
  let identity: string | undefined;
  let shown: string | undefined;
  return (view: V | null) => {
    if (!view || (identity !== undefined && view.sessionId !== identity)) {
      if (cleared) return undefined;
      cleared = true;
      return null;
    }
    const body = JSON.stringify(view);
    if (view.revision < highest || (view.revision === highest && !cleared && body === shown)) return undefined;
    identity = view.sessionId;
    highest = view.revision;
    cleared = false;
    shown = body;
    return view;
  };
}

export function receiptSubtotal(tenantId: string, runId: string, rows: readonly Receipt[]) {
  let pending = 0;
  let cancelled = 0;
  const charges = [];
  let posted = 0n;
  for (const row of rows) {
    if (row.state === "open" && row.actual === null) pending++;
    else if (row.state === "cancelled" && row.actual === null) cancelled++;
    else if (row.state === "settled" && typeof row.actual === "bigint") {
      posted += row.actual;
      charges.push({ ...row, actual: row.actual });
    } else return null;
  }
  const settled = charges.length ? jobCostByAgent({ tenantId, runId }, posted, charges) : null;
  if (settled && settled.status !== "matched") return null;
  return { runId, pending, cancelled, settled };
}
