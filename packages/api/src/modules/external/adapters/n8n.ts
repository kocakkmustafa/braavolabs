import { createHash } from "node:crypto";
import {
  assertPublicUrl,
  controlFailure,
  externalFetch,
  providerId,
  ProviderStatusError,
  retryStopEnabled,
  runAuthorityEnabled,
  type ControlResult,
  type ExternalAdapter,
  type ExternalConnConfig,
  type ExternalWorkflowSummary,
  type FetchResult,
  type NormalizedExecution,
  type NormalizedStatus,
} from "./types";

/** Map an n8n execution record to our normalised status. */
function mapStatus(e: any): NormalizedStatus {
  const s = String(e?.status ?? "").toLowerCase();
  if (s === "running" || s === "new" || s === "waiting") return "RUNNING";
  if (s === "success") return "COMPLETED";
  if (s === "error" || s === "failed" || s === "crashed") return "FAILED";
  if (s === "canceled" || s === "cancelled") return "CANCELLED";
  // Older n8n returns `finished: boolean` instead of `status`.
  if (e?.finished === true) return "COMPLETED";
  if (e?.finished === false) return "RUNNING";
  return "PENDING";
}

/** Build an n8n public-API URL from the instance base + a relative path. */
async function n8nUrl(baseUrl: string, path: string): Promise<URL> {
  const base = await assertPublicUrl(baseUrl);
  const root = base.toString().endsWith("/") ? base : new URL(base.toString() + "/");
  return new URL(path, root);
}

/** GET/POST against the n8n API with the shared header + a 12s timeout. */
async function n8nFetch(url: URL, apiKey: string, init?: RequestInit, timeoutMs?: number): Promise<Response> {
  return externalFetch(url, {
    ...init,
    headers: { "X-N8N-API-KEY": apiKey, Accept: "application/json", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  }, timeoutMs);
}

/** The n8n controls are in use here: names, finish times and archived workflows then follow what a real n8n answers. */
const controlsInUse = () => retryStopEnabled() || runAuthorityEnabled("N8N");

/** One page of workflows after the other. n8n names the next page itself. Ten pages are 1000 workflows; more are not listed. */
async function* workflowPages(cfg: ExternalConnConfig, timeoutMs?: number): AsyncGenerator<any[]> {
  const u = await n8nUrl(cfg.baseUrl, "api/v1/workflows");
  u.searchParams.set("limit", "100");
  for (let page = 0; page < 10; page++) {
    const res = await n8nFetch(u, cfg.apiKey, undefined, timeoutMs);
    if (!res.ok) throw new Error(`n8n API returned ${res.status}`);
    const body = (await res.json()) as { data?: any[]; nextCursor?: unknown };
    if (Array.isArray(body.data)) yield body.data;
    if (typeof body.nextCursor !== "string" || !body.nextCursor) return;
    u.searchParams.set("cursor", body.nextCursor);
  }
}

// An execution of n8n carries only the id of its workflow. The names are kept in memory per address and key: asked for
// when an id is new, again after an hour, and after ten minutes when an id was not found (null) or nobody answered.
const NAMES_KEPT_MS = 3_600_000, NAMES_AGAIN_MS = 600_000, NAMES_TIME_MS = 12_000, NAMES_CONNECTIONS = 500, NAMES_EACH = 1_000;
const knownNames = new Map<string, { at: number; whole: boolean; names: Map<string, string | null> }>();
async function workflowNames(cfg: ExternalConnConfig, ids: string[]): Promise<Map<string, string | null>> {
  if (!ids.length) return new Map();
  const key = createHash("sha256").update(`${cfg.baseUrl}\n${cfg.apiKey}`).digest("hex");
  let known = knownNames.get(key);
  const kept = known && ids.every(id => known!.names.has(id)) ? (!known.whole || ids.some(id => known!.names.get(id) === null) ? NAMES_AGAIN_MS : NAMES_KEPT_MS) : 0;
  if (!known || Date.now() - known.at >= kept) {
    const listed = new Map<string, string>(), until = Date.now() + NAMES_TIME_MS;
    let whole = false;
    try {
      for await (const page of workflowPages(cfg, 5_000)) {
        for (const w of page) {
          const id = providerId(w?.id);
          if (id && typeof w.name === "string" && w.name && listed.size < NAMES_EACH) listed.set(id, w.name.slice(0, 200));
        }
        whole = Date.now() <= until && listed.size < NAMES_EACH;
        if (!whole) break;
      }
    } catch { whole = false; /* no right to list, or no answer */ }
    // A list that was not read to its end takes no known name away.
    const names = new Map<string, string | null>(whole || (known?.names.size ?? 0) > NAMES_EACH ? listed : [...(known?.names ?? []), ...listed]);
    for (const id of ids) if (!names.has(id)) names.set(id, known?.names.get(id) ?? null);
    known = { at: Date.now(), whole, names };
  }
  // The one used last stands last; the first one goes when there are too many.
  knownNames.delete(key);
  if (knownNames.size >= NAMES_CONNECTIONS) knownNames.delete(knownNames.keys().next().value!);
  knownNames.set(key, known);
  return known.names;
}

/**
 * What n8n shows now: the highest execution id, and the highest one that repeats this execution (0: none). Running ones
 * are read first, so one that ends in between is in the second list. Null when n8n does not say.
 */
async function newestIds(cfg: ExternalConnConfig, targetId: string): Promise<{ any: number; repeat: number } | null> {
  const newest = { any: 0, repeat: 0 };
  try {
    for (const status of ["running", ""]) {
      const u = await n8nUrl(cfg.baseUrl, "api/v1/executions");
      u.searchParams.set("limit", "50");
      u.searchParams.set("includeData", "false");
      if (status) u.searchParams.set("status", status);
      const res = await n8nFetch(u, cfg.apiKey, undefined, 2_500);
      const data = res.ok ? ((await res.json()) as { data?: any[] }).data : null;
      if (!Array.isArray(data)) return null;
      for (const e of data) {
        const id = Number(e?.id) || 0;
        newest.any = Math.max(newest.any, id);
        if (e?.retryOf != null && String(e.retryOf) === targetId) newest.repeat = Math.max(newest.repeat, id);
      }
    }
    return newest;
  } catch {
    return null;
  }
}

/**
 * n8n adapter. Uses the public API: GET {baseUrl}/api/v1/executions with the
 * `X-N8N-API-KEY` header (the same header the outbound webhook bridge uses).
 * Execution ids are increasing integers — we carry the max seen as the cursor.
 */
export const n8nAdapter: ExternalAdapter = {
  platform: "N8N",
  // n8n's public API can list + activate/deactivate workflows, but cannot start
  // a run (that's a trigger-node/webhook concern). OTO-03: retry of one failed
  // execution and stop of one running execution are exposed only while
  // EXTERNAL_RETRY_STOP is ON (synthetic loopback proof only; the live
  // endpoints are part of the activation review).
  get capabilities() {
    // Flag OFF: exactly the earlier matrix (no retryExecution field at all).
    return retryStopEnabled()
      ? { discover: true, trigger: false, pauseResume: true, stopExecution: true, retryExecution: true }
      : { discover: true, trigger: false, pauseResume: true, stopExecution: false };
  },
  async fetchExecutions(cfg: ExternalConnConfig): Promise<FetchResult> {
    const base = await assertPublicUrl(cfg.baseUrl);
    const u = new URL("api/v1/executions", base.toString().endsWith("/") ? base : new URL(base.toString() + "/"));
    u.searchParams.set("limit", "50");
    u.searchParams.set("includeData", "false");

    const res = await externalFetch(u, {
      headers: { "X-N8N-API-KEY": cfg.apiKey, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`n8n API returned ${res.status}`);
    const body = (await res.json()) as { data?: any[] };
    const list = Array.isArray(body.data) ? body.data : [];
    // n8n leaves running executions out of the plain list; only a STOP needs them. An older n8n refuses this filter:
    // then they stay unknown and cannot be stopped from here, as before.
    if (retryStopEnabled()) {
      u.searchParams.set("status", "running");
      const running = await n8nFetch(u, cfg.apiKey).then(async r => (r.ok ? ((await r.json()) as { data?: any[] }).data : []), () => []).catch(() => []);
      const seen = new Set(list.map(e => String(e.id)));
      if (Array.isArray(running)) list.push(...running.filter(e => e?.id != null && !seen.has(String(e.id))));
    }

    const real = controlsInUse();
    const nameless = real ? list.filter(e => !(e.workflowData?.name ?? e.workflowName)).map(e => providerId(e.workflowId)) : [];
    const names = await workflowNames(cfg, [...new Set(nameless.filter((id): id is string => id != null))]);
    const executions: NormalizedExecution[] = list.map((e) => ({
      externalId: String(e.id),
      workflowId: providerId(e.workflowId),
      workflowName: e.workflowData?.name ?? e.workflowName ?? names.get(String(e.workflowId)) ?? undefined,
      status: mapStatus(e),
      startedAt: e.startedAt ?? undefined,
      // n8n gives a waiting execution the time at which it began to wait as its stop time.
      finishedAt: real && mapStatus(e) === "RUNNING" ? undefined : e.stoppedAt ?? e.finishedAt ?? undefined,
      raw: { id: e.id, finished: e.finished, mode: e.mode, status: e.status, retryOf: e.retryOf, workflowId: e.workflowId == null ? undefined : String(e.workflowId) },
    }));

    const maxId = list.reduce(
      (m, e) => Math.max(m, Number(e.id) || 0),
      Number(cfg.cursor) || 0,
    );
    return { executions, cursor: maxId ? String(maxId) : cfg.cursor ?? undefined };
  },

  async discoverWorkflows(cfg: ExternalConnConfig): Promise<ExternalWorkflowSummary[]> {
    const list: any[] = [];
    for await (const page of workflowPages(cfg)) list.push(...page);
    // n8n lists archived workflows too; it refuses to activate one, so there is nothing to control.
    return list.filter(w => !(controlsInUse() && w.isArchived === true)).map((w) => ({ id: String(w.id), name: w.name ?? `workflow ${w.id}`, active: !!w.active }));
  },

  async setActive(cfg: ExternalConnConfig, targetId: string, active: boolean): Promise<ControlResult> {
    const verb = active ? "activate" : "deactivate";
    const u = await n8nUrl(cfg.baseUrl, `api/v1/workflows/${encodeURIComponent(targetId)}/${verb}`);
    const res = await n8nFetch(u, cfg.apiKey, { method: "POST" });
    if (!res.ok) throw new ProviderStatusError(`n8n ${verb} returned ${res.status}`, res.status);
    return { ok: true, detail: `Workflow ${active ? "resumed" : "paused"}`, raw: { workflowId: targetId, active } };
  },

  async readExecution(cfg: ExternalConnConfig, targetId: string) {
    const u = await n8nUrl(cfg.baseUrl, `api/v1/executions/${encodeURIComponent(targetId)}`);
    u.searchParams.set("includeData", "false");
    const res = await n8nFetch(u, cfg.apiKey);
    if (!res.ok) throw new ProviderStatusError(`n8n execution returned ${res.status}`, res.status);
    const e: any = await res.json();
    if (providerId(e?.id) !== targetId) throw new Error("n8n answered with another execution");
    return { workflowId: providerId(e.workflowId), status: mapStatus(e), retried: e.retrySuccessId != null };
  },

  async retryExecution(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult> {
    if (!retryStopEnabled()) throw new Error("Retry is not enabled");
    const u = await n8nUrl(cfg.baseUrl, `api/v1/executions/${encodeURIComponent(targetId)}/retry`);
    const before = await newestIds(cfg, targetId);
    try {
      // The workflow as it was when it failed, not a version that somebody has saved since.
      const res = await n8nFetch(u, cfg.apiKey, { method: "POST", body: JSON.stringify({ loadWorkflow: false }) });
      if (!res.ok) throw new ProviderStatusError(`n8n retry returned ${res.status}`, res.status);
    } catch (err) {
      // n8n answers only when the repeated run has ended, often after our time limit. It counts when n8n shows a repeat
      // newer than everything it had before; without one the outcome stays unknown.
      const after = before && controlFailure(err) === "UNKNOWN" ? await newestIds(cfg, targetId) : null;
      if (!before || !after || after.repeat <= before.any) throw err;
      return { ok: true, detail: "Execution retried (n8n shows a new execution of it)", raw: { executionId: targetId } };
    }
    return { ok: true, detail: "Execution retried", raw: { executionId: targetId } };
  },

  async stopExecution(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult> {
    if (!retryStopEnabled()) throw new Error("Stop is not enabled");
    const u = await n8nUrl(cfg.baseUrl, `api/v1/executions/${encodeURIComponent(targetId)}/stop`);
    const res = await n8nFetch(u, cfg.apiKey, { method: "POST" });
    if (!res.ok) throw new ProviderStatusError(`n8n stop returned ${res.status}`, res.status);
    return { ok: true, detail: "Execution stopped", raw: { executionId: targetId } };
  },
};
