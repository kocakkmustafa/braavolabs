/**
 * External-automation adapter contract.
 *
 * Each connected platform (n8n / Make / Zapier / generic) implements
 * `fetchExecutions`, returning the platform's recent runs normalised to our
 * RunStatus vocabulary. The poller upserts them into ExternalRun so the
 * dashboard shows native + external runs in one pane of glass.
 */
import { assertSafeExternalUrl, safeExternalFetch } from "../../../lib/ssrf";

export type NormalizedStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface NormalizedExecution {
  /** The external system's own execution id — natural upsert key. */
  externalId: string;
  workflowName?: string;
  status: NormalizedStatus;
  startedAt?: string;
  finishedAt?: string;
  /** Bounded raw snapshot for the detail view (never the full payload). */
  raw?: unknown;
}

export interface FetchResult {
  executions: NormalizedExecution[];
  /** Opaque per-platform incremental cursor (e.g. last execution id seen). */
  cursor?: string;
}

export interface ExternalConnConfig {
  baseUrl: string;
  apiKey: string;
  cursor?: string | null;
}

// ── Control plane ──────────────────────────────────────────────
// The poll path only READS (fetchExecutions). The control plane lets the user
// (and, later, an approval-gated agent) ACT on the connected platform from one
// pane: trigger a run, pause/resume the automation, stop a running execution.
//
// Capabilities are declared HONESTLY per platform — we never expose a button
// the platform's API can't back. e.g. n8n's public API can activate/deactivate
// a workflow but cannot stop a running execution, and Zapier exposes no
// run-control API at all (so its only lever is a generic trigger webhook).

export type ExternalActionType = "TRIGGER" | "PAUSE" | "RESUME" | "STOP";

export interface ExternalCapabilities {
  /** List the automations on the platform (GET workflows/scenarios). */
  discover: boolean;
  /** Start a fresh run of an automation. */
  trigger: boolean;
  /** Activate / deactivate the automation (pause = future runs stop firing). */
  pauseResume: boolean;
  /** Stop an in-flight execution (rare — most platforms can't). */
  stopExecution: boolean;
}

export interface ExternalWorkflowSummary {
  id: string;
  name: string;
  /** Whether the automation is currently active/enabled, when knowable. */
  active?: boolean;
}

export interface ControlResult {
  ok: boolean;
  /** Human-readable outcome for the audit log + UI toast. */
  detail?: string;
  /** Bounded raw snapshot (never the full payload). */
  raw?: unknown;
}

export interface ExternalAdapter {
  platform: string;
  /** What this platform's API actually supports — drives the UI + the gate. */
  capabilities: ExternalCapabilities;
  fetchExecutions(cfg: ExternalConnConfig): Promise<FetchResult>;
  /** List automations. Required when capabilities.discover is true. */
  discoverWorkflows?(cfg: ExternalConnConfig): Promise<ExternalWorkflowSummary[]>;
  /**
   * Control actions. `targetId` is platform-specific:
   * - trigger / pause / resume → workflow or scenario id
   * - stopExecution → the running execution id
   * - GENERIC trigger → a full https webhook URL to POST to
   * Each is only present when its capability flag is true.
   */
  triggerWorkflow?(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult>;
  setActive?(cfg: ExternalConnConfig, targetId: string, active: boolean): Promise<ControlResult>;
  stopExecution?(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult>;
}

// ── Shared outbound-URL validation ──
// A tenant supplies the base URL. Validation and the request itself both go
// through lib/ssrf: `assertPublicUrl` is an early, user-friendly check, and
// `externalFetch` re-resolves and pins the destination for the actual request
// (no validate-then-fetch gap, redirects limited to the same origin).
export async function assertPublicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported protocol: ${url.protocol}`);
  }
  await assertSafeExternalUrl(url.toString());
  return url;
}

/** Outbound request to a tenant-supplied URL with the shared timeout. */
export async function externalFetch(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 12_000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await safeExternalFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
