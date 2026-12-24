import {
  assertPublicUrl,
  externalFetch,
  providerId,
  ProviderStatusError,
  retryStopEnabled,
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
async function n8nFetch(url: URL, apiKey: string, init?: RequestInit): Promise<Response> {
  return externalFetch(url, {
    ...init,
    headers: { "X-N8N-API-KEY": apiKey, Accept: "application/json", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  });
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

    const executions: NormalizedExecution[] = list.map((e) => ({
      externalId: String(e.id),
      workflowId: providerId(e.workflowId),
      workflowName: e.workflowData?.name ?? e.workflowName ?? undefined,
      status: mapStatus(e),
      startedAt: e.startedAt ?? undefined,
      finishedAt: e.stoppedAt ?? e.finishedAt ?? undefined,
      raw: { id: e.id, finished: e.finished, mode: e.mode, status: e.status, retryOf: e.retryOf, workflowId: e.workflowId == null ? undefined : String(e.workflowId) },
    }));

    const maxId = list.reduce(
      (m, e) => Math.max(m, Number(e.id) || 0),
      Number(cfg.cursor) || 0,
    );
    return { executions, cursor: maxId ? String(maxId) : cfg.cursor ?? undefined };
  },

  async discoverWorkflows(cfg: ExternalConnConfig): Promise<ExternalWorkflowSummary[]> {
    const u = await n8nUrl(cfg.baseUrl, "api/v1/workflows");
    u.searchParams.set("limit", "100");
    const list: any[] = [];
    // n8n names the next page itself. Ten pages are 1000 workflows; more are not listed.
    for (let page = 0; page < 10; page++) {
      const res = await n8nFetch(u, cfg.apiKey);
      if (!res.ok) throw new Error(`n8n API returned ${res.status}`);
      const body = (await res.json()) as { data?: any[]; nextCursor?: unknown };
      if (Array.isArray(body.data)) list.push(...body.data);
      if (typeof body.nextCursor !== "string" || !body.nextCursor) break;
      u.searchParams.set("cursor", body.nextCursor);
    }
    return list.map((w) => ({ id: String(w.id), name: w.name ?? `workflow ${w.id}`, active: !!w.active }));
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
    // The workflow as it was when it failed, not a version that somebody has saved since.
    const res = await n8nFetch(u, cfg.apiKey, { method: "POST", body: JSON.stringify({ loadWorkflow: false }) });
    if (!res.ok) throw new ProviderStatusError(`n8n retry returned ${res.status}`, res.status);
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
