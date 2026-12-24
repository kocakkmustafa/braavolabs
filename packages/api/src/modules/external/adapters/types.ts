/**
 * External-automation adapter contract.
 *
 * Each connected platform (n8n / Make / Zapier / generic) implements
 * `fetchExecutions`, returning the platform's recent runs normalised to our
 * RunStatus vocabulary. The poller upserts them into ExternalRun so the
 * dashboard shows native + external runs in one pane of glass.
 */
import { deniedBeforeSend, isDeniedBeforeSend, isFailedAfterSend } from "../../../lib/egress-rules";
import { assertSafeExternalUrl, safeExternalFetch } from "../../../lib/ssrf";

export type NormalizedStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface NormalizedExecution {
  /** The external system's own execution id — natural upsert key. */
  externalId: string;
  /** OTO-03: the platform's id of the workflow or scenario that ran. A retry is bound to it; without it none is allowed. */
  workflowId?: string;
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

// OTO-03: RETRY re-runs one FAILED execution and is never a TRIGGER; STOP ends
// one RUNNING execution. Each needs its own approval (see n8n-authority).
export type ExternalActionType = "TRIGGER" | "PAUSE" | "RESUME" | "STOP" | "RETRY";

/** OTO-03 rollout flag for RETRY and STOP: the literal "true" only, read at call time. */
export function retryStopEnabled(): boolean {
  return process.env.EXTERNAL_RETRY_STOP === "true";
}

/**
 * ENT-10: the switch under which a run may hold the pinned control authority for a platform
 * (n8n-authority.ts). Own switch per platform, the literal "true" only, read at call time.
 */
export function runAuthorityEnabled(platform: string): boolean {
  if (platform === "N8N") return process.env.N8N_RUN_AUTHORITY === "true";
  if (platform === "MAKE") return process.env.MAKE_RUN_AUTHORITY === "true";
  return false;
}

/**
 * OTO-03: whether RETRY and STOP of one execution exist on this platform now. n8n with EXTERNAL_RETRY_STOP; Make only
 * together with its own authority switch, because without it Make has no pinned approval that could carry them.
 */
export function executionControlEnabled(platform: string): boolean {
  return retryStopEnabled() && (platform === "N8N" || (platform === "MAKE" && runAuthorityEnabled(platform)));
}

/**
 * Controls that need a fresh pinned run approval and are never direct: every n8n control, and with
 * MAKE_RUN_AUTHORITY ON the pause and resume of a Make scenario, plus (EXTERNAL_RETRY_STOP) retry and
 * stop of one Make execution. A Make TRIGGER keeps its own bound approval; without the switch Make
 * works as before.
 */
export function needsPinnedApproval(platform: string, action: string): boolean {
  if (platform === "N8N") return true;
  if (platform !== "MAKE") return false;
  return action === "RETRY" || action === "STOP" ? executionControlEnabled(platform)
    : (action === "PAUSE" || action === "RESUME") && runAuthorityEnabled(platform);
}

/** A provider id as text when it is one of sane length, else undefined (external_runs.workflow_id takes 1 to 256). */
export function providerId(value: unknown): string | undefined {
  const id = typeof value === "string" ? value : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
  return id.length >= 1 && id.length <= 256 ? id : undefined;
}

/** The platform answered with a status that is not a success. The status decides what is known about the action. */
export class ProviderStatusError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ProviderStatusError";
  }
}

/**
 * What a failed control request says about the action:
 *   REFUSED      the platform's own API answered that it did not take the request (never a webhook's answer);
 *   NOT_REACHED  no request left this host;
 *   UNKNOWN      everything else (time-out, lost connection, 5xx, an answer that
 *                cannot be read): the platform may have done it.
 */
export type ControlFailure = "REFUSED" | "NOT_REACHED" | "UNKNOWN";

// 408 and 424: the platform gave up waiting, not a refusal (Make documents 424 as "Connection action timed out").
const WAITED = [408, 424];
const NO_CONNECTION = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"];

export function controlFailure(err: unknown): ControlFailure {
  if (err instanceof ProviderStatusError) {
    return err.status >= 400 && err.status < 500 && !WAITED.includes(err.status) ? "REFUSED" : "UNKNOWN";
  }
  if (isFailedAfterSend(err)) return "UNKNOWN"; // a redirect was followed: the first request had arrived
  const code = (err as { code?: unknown } | null)?.code;
  return isDeniedBeforeSend(err) || (typeof code === "string" && NO_CONNECTION.includes(code)) ? "NOT_REACHED" : "UNKNOWN";
}

export interface ExternalCapabilities {
  /** List the automations on the platform (GET workflows/scenarios). */
  discover: boolean;
  /** Start a fresh run of an automation. */
  trigger: boolean;
  /** Activate / deactivate the automation (pause = future runs stop firing). */
  pauseResume: boolean;
  /** Stop an in-flight execution (rare — most platforms can't). */
  stopExecution: boolean;
  /** Re-run one failed execution (OTO-03). Never a substitute for trigger. */
  retryExecution?: boolean;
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
   * - retryExecution → the failed execution id
   * - GENERIC trigger → a full https webhook URL to POST to
   * Each is only present when its capability flag is true.
   */
  triggerWorkflow?(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult>;
  setActive?(cfg: ExternalConnConfig, targetId: string, active: boolean): Promise<ControlResult>;
  stopExecution?(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult>;
  retryExecution?(cfg: ExternalConnConfig, targetId: string): Promise<ControlResult>;
  /**
   * What the platform says about one execution right now. Read before a retry or a stop is sent, because the
   * mirrored row is only as new as the last poll. Required when capabilities.retryExecution is true.
   */
  readExecution?(cfg: ExternalConnConfig, targetId: string): Promise<{ workflowId?: string; status: NormalizedStatus; retried?: boolean }>;
}

// ── Shared outbound-URL validation ──
// A tenant supplies the base URL. Validation and the request itself both go
// through lib/ssrf: `assertPublicUrl` is an early, user-friendly check, and
// `externalFetch` re-resolves and pins the destination for the actual request
// (no validate-then-fetch gap, redirects limited to the same origin).
//
// BRA-093: the request carries the tenant's API key / webhook secret, so it must
// be encrypted. Only https:// is accepted. The single exception is a LOCAL
// DEVELOPMENT escape hatch, off unless EXTERNAL_ALLOW_INSECURE_HTTP is the
// literal "true" (never set in production): then http:// is allowed to a
// loopback host only (localhost, 127.0.0.1, [::1]) so a developer can point the
// adapters at an n8n running on the same machine. Private-network and public
// hosts over plain http stay refused whatever the flag says.

/** Message stored in `lastError` for a connection saved before BRA-093 with an http:// URL. */
export const HTTP_NOT_ALLOWED_MESSAGE =
  "Plain http:// is not allowed for automation connections (the API key would travel unencrypted). Delete this connection and add it again with an https:// URL.";

/** Read at call time (like lib/outbound-gates): the literal "true" only. */
export function insecureLoopbackHttpAllowed(): boolean {
  return process.env.EXTERNAL_ALLOW_INSECURE_HTTP === "true";
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/** True when this URL is plain http to a loopback host AND the dev flag is on. */
function isAllowedLocalHttp(url: URL): boolean {
  return url.protocol === "http:" && insecureLoopbackHttpAllowed() && isLoopbackHostname(url.hostname);
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol === "https:") {
    await assertSafeExternalUrl(url.toString());
    return url;
  }
  if (url.protocol === "http:") {
    if (!isAllowedLocalHttp(url)) throw new Error(HTTP_NOT_ALLOWED_MESSAGE);
    await assertSafeExternalUrl(url.toString(), { allowLoopback: true });
    return url;
  }
  throw new Error(`Unsupported protocol: ${url.protocol}`);
}

const MAKE_HOST = /^(?:[a-z0-9-]+\.)*make\.com$|^(?:[a-z0-9-]+\.)*make\.celonis\.com$/;

/**
 * AJS-12: the Make account key is sent to the connection's own base URL, so that URL must be a Make zone host
 * (make.com, its regional subdomains, Make's Celonis zones). The loopback http escape stays what it already is: off
 * unless the dev flag is on.
 */
export function isMakeHost(url: URL): boolean {
  if (isAllowedLocalHttp(url)) return true;
  return url.protocol === "https:" && (url.port === "" || url.port === "443") && !url.username && !url.password && MAKE_HOST.test(url.hostname.toLowerCase());
}

/** Host check first, before any DNS lookup of a name the tenant chose. */
export async function assertMakeUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  // Plain http keeps its own refusal text (assertPublicUrl); an https name is checked before it is resolved.
  if (url.protocol === "https:") assertMakeHost(url);
  return assertMakeHost(await assertPublicUrl(raw));
}

export function assertMakeHost(url: URL): URL {
  if (!isMakeHost(url)) throw new Error("Make baseUrl must be an https make.com address");
  return url;
}

/** Outbound request to a tenant-supplied URL with the shared timeout. */
export async function externalFetch(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 12_000,
): Promise<Response> {
  const target = url instanceof URL ? url : new URL(url);
  // Re-check the scheme at request time too (an adapter must not reach the socket with plain http, even if a caller skipped assertPublicUrl).
  if (target.protocol === "http:" && !isAllowedLocalHttp(target)) throw deniedBeforeSend(new Error(HTTP_NOT_ALLOWED_MESSAGE));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await safeExternalFetch(
      target,
      { ...init, signal: controller.signal },
      { ...(isAllowedLocalHttp(target) ? { allowLoopback: true } : {}), tenantEgress: { purpose: "external" } },
    );
  } finally {
    clearTimeout(timer);
  }
}
