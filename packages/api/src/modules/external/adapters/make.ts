import {
  assertMakeUrl,
  executionControlEnabled,
  externalFetch,
  ProviderStatusError,
  runAuthorityEnabled,
  type ControlResult,
  type ExternalAdapter,
  type ExternalConnConfig,
  type ExternalWorkflowSummary,
  type FetchResult,
  type NormalizedExecution,
  type NormalizedStatus,
} from "./types";
import { mapGenericStatus, toIso, pickArray } from "./generic";

/**
 * From a Make scenario-logs baseUrl derive the API root + the scenario id, e.g.
 *   https://eu1.make.com/api/v2/scenarios/12345/logs
 *     → { apiBase: https://eu1.make.com/api/v2/, scenarioId: "12345" }
 * Control endpoints live alongside /logs on the same zone host.
 */
async function parseMakeBase(baseUrl: string): Promise<{ apiBase: URL; scenarioId: string }> {
  const url = await assertMakeUrl(baseUrl);
  const m = url.pathname.match(/\/scenarios\/(\d+)/);
  if (!m) throw new Error("Make baseUrl must contain /scenarios/{id} (paste the scenario logs URL)");
  return { apiBase: new URL(`${url.origin}/api/v2/`), scenarioId: m[1] };
}

async function makeFetch(url: URL, apiKey: string, init?: RequestInit): Promise<Response> {
  return externalFetch(url, {
    ...init,
    headers: { Authorization: `Token ${apiKey}`, Accept: "application/json" },
  });
}

/**
 * Make (Integromat) adapter — Make API v2.
 *
 * Make's run history is per-scenario, so the connection's baseUrl is a Make
 * scenario-logs endpoint, e.g.
 *   https://eu1.make.com/api/v2/scenarios/{scenarioId}/logs
 * (zone host varies: eu1/eu2/us1…). Auth is `Authorization: Token {apiKey}`.
 * If the user pastes the scenario URL without the trailing `/logs`, we append
 * it best-effort. Responses wrap the list in `scenarioLogs` (older shapes use
 * `data` or a bare array — all handled).
 */

const LOG_STATUS: Record<string, NormalizedStatus> = { "1": "COMPLETED", "2": "FAILED", "3": "FAILED" };
// A warning is a run in which a module failed; it was already read as FAILED when Make sent the word.
const DISPLAY_STATUS: Record<string, NormalizedStatus> = {
  RUNNING: "RUNNING", WAITING: "RUNNING", PAUSED: "RUNNING", SUCCESS: "COMPLETED", WARNING: "FAILED", ERROR: "FAILED",
};

export function mapMakeStatus(log: any): NormalizedStatus {
  // The logs API answers status 1 (success), 2 (warning) or 3 (error) and none for an active execution; displayStatus
  // names every state. A number has to be read before the words: "1" is also what a generic feed calls success.
  const shown = typeof log?.displayStatus === "string" ? DISPLAY_STATUS[log.displayStatus.toUpperCase()] : undefined;
  if (shown) return shown;
  const code = LOG_STATUS[String(log?.status ?? "").trim()];
  if (code) return code;
  const s = String(log?.status ?? log?.type ?? "").toLowerCase();
  if (s.includes("success") || s === "ok") return "COMPLETED";
  if (s.includes("error") || s.includes("fail") || s.includes("warning")) return "FAILED";
  if (s.includes("incomplete") || s.includes("running") || s.includes("processing")) return "RUNNING";
  if (s.includes("cancel") || s.includes("stop")) return "CANCELLED";
  return mapGenericStatus(log?.status ?? log?.type);
}

export const makeAdapter: ExternalAdapter = {
  platform: "MAKE",
  // Make API v2 can list (the scenario in baseUrl), run, and start/stop a
  // scenario. OTO-03: replay of one failed execution and stop of one running one
  // only while EXTERNAL_RETRY_STOP and MAKE_RUN_AUTHORITY are both ON.
  get capabilities() {
    return executionControlEnabled("MAKE")
      ? { discover: true, trigger: true, pauseResume: true, stopExecution: true, retryExecution: true }
      : { discover: true, trigger: true, pauseResume: true, stopExecution: false };
  },
  async fetchExecutions(cfg: ExternalConnConfig): Promise<FetchResult> {
    const base = await assertMakeUrl(cfg.baseUrl);
    let target = base.toString();
    if (!/\/logs\/?(?:$|\?)/.test(target)) {
      target = target.replace(/\/$/, "") + "/logs";
    }
    const u = new URL(target);
    if (!u.searchParams.has("limit")) u.searchParams.set("limit", "50");

    const res = await externalFetch(u, {
      headers: { Authorization: `Token ${cfg.apiKey}`, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Make API returned ${res.status}`);
    const body: any = await res.json();
    // Rows of type "modify" are the scenario's change history, not executions.
    const list = pickArray(body, ["scenarioLogs", "data"]).filter((e: any) => e?.type !== "modify");
    const scenarioId = u.pathname.match(/\/scenarios\/(\d+)/)?.[1];

    const executions: NormalizedExecution[] = list
      .slice(0, 100)
      .map((e: any): NormalizedExecution => {
        const id = e?.imt_id ?? e?.id ?? e?.executionId;
        const startedAt = toIso(e?.timestamp ?? e?.created ?? e?.startedAt);
        return {
          externalId: String(id ?? `make@${startedAt ?? ""}`),
          // Make's execution calls take the row's `id`. A row kept under another name cannot be controlled, so it gets
          // no scenario id and RETRY and STOP of it stay refused.
          ...(scenarioId && id != null && id === e?.id ? { workflowId: scenarioId } : {}),
          workflowName: e?.scenarioName ?? e?.name ?? undefined,
          status: mapMakeStatus(e),
          startedAt,
          finishedAt: toIso(e?.finishedAt ?? e?.stopped),
          raw: { status: e?.status, type: e?.type, operations: e?.operations, transfer: e?.transfer },
        };
      })
      .filter((e) => e.externalId !== "make@");

    const maxNumeric = executions.reduce((m, e) => {
      const n = Number(e.externalId);
      return Number.isFinite(n) ? Math.max(m, n) : m;
    }, Number(cfg.cursor) || 0);
    return { executions, cursor: maxNumeric ? String(maxNumeric) : cfg.cursor ?? undefined };
  },

  async discoverWorkflows(cfg: ExternalConnConfig): Promise<ExternalWorkflowSummary[]> {
    // The connection is scenario-scoped (baseUrl is one scenario's logs), so we
    // surface that single scenario rather than the whole account.
    const { apiBase, scenarioId } = await parseMakeBase(cfg.baseUrl);
    const res = await makeFetch(new URL(`scenarios/${scenarioId}`, apiBase), cfg.apiKey);
    if (!res.ok) throw new Error(`Make API returned ${res.status}`);
    const body: any = await res.json();
    const s = body?.scenario ?? body;
    return [{ id: scenarioId, name: s?.name ?? `scenario ${scenarioId}`, active: !!(s?.isActive ?? s?.scheduling) }];
  },

  async triggerWorkflow(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult> {
    const { apiBase, scenarioId } = await parseMakeBase(cfg.baseUrl);
    const id = targetId || scenarioId;
    const res = await makeFetch(new URL(`scenarios/${id}/run`, apiBase), cfg.apiKey, { method: "POST" });
    if (!res.ok) throw new ProviderStatusError(`Make run returned ${res.status}`, res.status);
    return { ok: true, detail: "Scenario run triggered", raw: { scenarioId: id } };
  },

  async readExecution(cfg: ExternalConnConfig, targetId: string) {
    const { apiBase, scenarioId } = await parseMakeBase(cfg.baseUrl);
    const res = await makeFetch(new URL(`scenarios/${scenarioId}/executions/${encodeURIComponent(targetId)}`, apiBase), cfg.apiKey);
    if (!res.ok) throw new ProviderStatusError(`Make execution returned ${res.status}`, res.status);
    const body: any = await res.json();
    // The path names the scenario; an execution of another one is not found there.
    return { workflowId: scenarioId, status: mapMakeStatus({ displayStatus: body?.status }) };
  },

  /** Make calls it replay: a new execution with the data of the old one, on the latest version of the scenario. */
  async retryExecution(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult> {
    if (!executionControlEnabled("MAKE")) throw new Error("Retry is not enabled");
    const { apiBase, scenarioId } = await parseMakeBase(cfg.baseUrl);
    const res = await makeFetch(new URL(`scenarios/${scenarioId}/executions/${encodeURIComponent(targetId)}/replay`, apiBase), cfg.apiKey, { method: "POST" });
    if (!res.ok) throw new ProviderStatusError(`Make replay returned ${res.status}`, res.status);
    return { ok: true, detail: "Execution replayed on the latest version of the scenario", raw: { executionId: targetId } };
  },

  async stopExecution(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult> {
    if (!executionControlEnabled("MAKE")) throw new Error("Stop is not enabled");
    const { apiBase, scenarioId } = await parseMakeBase(cfg.baseUrl);
    const res = await makeFetch(new URL(`scenarios/${scenarioId}/executions/${encodeURIComponent(targetId)}/stop`, apiBase), cfg.apiKey, { method: "POST" });
    if (!res.ok) throw new ProviderStatusError(`Make stop returned ${res.status}`, res.status);
    // 202: not started yet; Make ends it before its first module. Without `force` a running module finishes first.
    return { ok: true, detail: res.status === 202 ? "Execution will be stopped before it starts" : "Execution stopped", raw: { executionId: targetId } };
  },

  async setActive(cfg: ExternalConnConfig, targetId: string, active: boolean): Promise<ControlResult> {
    const { apiBase, scenarioId } = await parseMakeBase(cfg.baseUrl);
    const id = targetId || scenarioId;
    const verb = active ? "start" : "stop";
    const res = await makeFetch(new URL(`scenarios/${id}/${verb}`, apiBase), cfg.apiKey, { method: "POST" });
    if (!res.ok) throw new ProviderStatusError(`Make ${verb} returned ${res.status}`, res.status);
    // ENT-10: Make documents the answer as { scenario: { id, isActive } }. Under the pinned authority only that
    // answer counts as done; anything else stays an unknown outcome (docs/runbooks/external-make-control.md).
    if (runAuthorityEnabled("MAKE")) {
      const body: any = await res.json().catch(() => null);
      if (body?.scenario?.isActive !== active) throw new Error(`Make ${verb} did not confirm the scenario state`);
    }
    return { ok: true, detail: `Scenario ${active ? "resumed" : "paused"}`, raw: { scenarioId: id, active } };
  },
};
