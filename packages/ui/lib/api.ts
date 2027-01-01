import { parseConnectorCost } from "./connector-cost";
import { parseEgressView, type EgressApproval, type EgressRule } from "./egress-rules";
import type { ComputerScope, ComputerScopes } from "./computer-scope";
import type { InboxBucket, JobCodeSummary, JobReceipt, ModelsOverview } from "@ai-company-os/core";
import { parseRunsPage, parseApprovalGroupsPage } from "./inboxParse";
import { parseCompareOptions, parseCompareSession, type CompareRequest } from "./compare";
import { parseApprovalDecision } from "./approvalDecision";
import { parseOpened } from "./approvalOpen";
import type { ControlReview } from "./inboxActions";
import { parseCompanySummary } from "./company-summary/parse";
import { parsePlanResponse, parseStartResponse, planRequestBody } from "./planCardParse";
import type { CostConsent } from "./run-cost/consent";
import { requestDeadline } from "./request-deadline";
import { parseReviewList, parseReviewView } from "./ordered-reviews/parse";
import { draftKey } from "./one-time-key";
import { payOnce } from "./paid-once";
import { stampRuns } from "./runPlace";
import { defaultLocale, localeFromCookieHeader } from "../i18n/locales";
import {
  captureAuthSession, isAuthSessionCurrent, refreshAuthSession,
  useAppStore, type AuthSessionSnapshot,
} from "./store";
import { COOKIE_SESSION_MARKER, isCookieMode } from "./cookie-session";

export const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8080/api/v1";

function activeRequestLocale(): string {
  try { return localeFromCookieHeader(typeof document === "undefined" ? "" : document.cookie); }
  catch { return defaultLocale; }
}

function localizedHeaders(defaults: Record<string, string>, supplied: HeadersInit | undefined, locale: string): Record<string, string> {
  const merged = new Headers(defaults);
  new Headers(supplied).forEach((value, key) => merged.set(key, value));
  // Header names are case-insensitive; a caller/OS hint cannot append a
  // second value which overrides the explicit application preference.
  merged.set("Accept-Language", locale);
  return Object.fromEntries(merged.entries());
}

interface FetchOptions extends RequestInit {
  token?: string;
  /** One total request budget, including body and a single authentication replay. */
  timeoutMs?: number;
  /** It costs money: the same press is paid once, also when its answer is lost (paid-once.ts). A text stands for the content where the body also carries a yes to a cost limit. */
  paid?: true | string;
  /** The answer is a file, not JSON. */
  file?: true;
}

export class ApiRequestError extends Error {
  /** The server has written this answer down under the id of the press. */
  replayed = false;
  /** The refusal behind this answer, unread: see lib/refusal.ts. */
  errorReason?: unknown;
  /** Only with MEDIA_FAILED, unread: see lib/kept-media.ts. */
  mediaReason?: unknown;
  constructor(public readonly status: number, message: string, public readonly code?: string, public readonly serverError?: string,
    /** Only with ACCOUNT_CLOSED at sign-in: see closed-account.ts. */ public readonly closedAccountToken?: string,
    /** Only with a cost-consent refusal, unread: see run-cost/consent.ts. */ public readonly costQuote?: unknown,
    /** Only with SECOND_STEP_REQUIRED at sign-in: see second-step.ts. */ public readonly secondStepHandle?: string) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/** A superseded request must not change or replay against another session. */
export class SessionChangedError extends Error {
  constructor() {
    super("Session changed while the request was in flight.");
    this.name = "SessionChangedError";
  }
}

function assertSession(session: AuthSessionSnapshot): void {
  if (!isAuthSessionCurrent(session)) throw new SessionChangedError();
}

// ─── Session refresh on 401 ─────────────────────────────────────────
//
// Access tokens expire after 1h while the refresh token lives for days.
// Without interception every API call after the first hour throws and
// the app looks broken until the user manually re-logs. On the first
// 401 of an authenticated call we redeem the stored refresh token once
// and replay the original request with the new access token.
//
// Single-flight: the server ROTATES the refresh token on use (the old
// one is revoked), so concurrent 401s must share one in-flight refresh —
// a second redeem of the same token would 401 and log everyone out.
let refreshInFlight: {
  session: AuthSessionSnapshot;
  promise: Promise<string | null>;
} | null = null;

async function refreshAccessToken(session: AuthSessionSnapshot): Promise<string | null> {
  assertSession(session);
  const { refreshToken } = session;
  const cookieMode = isCookieMode();
  // Cookie mode: the httpOnly refresh cookie is the credential; no in-memory token needed.
  if (!refreshToken && !cookieMode) return null;
  // A caller leaving the shared refresh must not cancel its other waiters.
  const deadline = requestDeadline(30_000);
  try {
    const res = await deadline.wait(fetch(`${API_BASE}/auth/refresh`, {
      signal: deadline.signal,
      method: "POST",
      // credentials: send the httpOnly refresh cookie under AUTH_COOKIE_MODE;
      // the server falls back to it when the body omits refreshToken (which is
      // the case once the store stops persisting tokens in cookie-mode).
      credentials: "include",
      headers: localizedHeaders({
        "Content-Type": "application/json",
        ...(cookieMode && { "X-Requested-With": "XMLHttpRequest" }),
      }, undefined, activeRequestLocale()),
      body: JSON.stringify(refreshToken ? { refreshToken } : {}),
    }));
    assertSession(session);
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) return null;
      throw new ApiRequestError(res.status, "Authentication service temporarily unavailable.");
    }
    const data: {
      token?: string;
      refreshToken?: string;
      tenant?: { id: string };
    } = await deadline.wait(res.json());
    assertSession(session);
    const next = cookieMode ? COOKIE_SESSION_MARKER : (data.token as string);
    if (!refreshAuthSession(session, next, data.tenant?.id ?? session.tenantId ?? "", cookieMode ? null : (data.refreshToken as string))) {
      throw new SessionChangedError();
    }
    return next;
  } catch (error) {
    if (error instanceof ApiRequestError || error instanceof SessionChangedError) throw error;
    throw new ApiRequestError(0, "Authentication service temporarily unavailable.");
  } finally { deadline.dispose(); }
}

function refreshOnce(session: AuthSessionSnapshot): Promise<string | null> {
  assertSession(session);
  const current = captureAuthSession();
  // A slower 401 can arrive after the first request already rotated this pair.
  // Reuse that result instead of consuming the snapshot's revoked refresh token.
  if (current.token && (current.token !== session.token || current.refreshToken !== session.refreshToken)) {
    return Promise.resolve(current.token);
  }
  if (refreshInFlight && refreshInFlight.session.revision === session.revision
    && refreshInFlight.session.tenantId === session.tenantId) return refreshInFlight.promise;
  const promise = refreshAccessToken(session).finally(() => {
    if (refreshInFlight?.promise === promise) refreshInFlight = null;
  });
  refreshInFlight = { session, promise };
  return promise;
}

/**
 * Cookie mode, after a reload: the store holds no token, so rebuild the
 * session from the httpOnly cookie with one silent refresh. Resolves true when
 * a session was established, false when the cookie is missing/expired.
 */
export async function restoreSessionFromCookie(): Promise<boolean> {
  try {
    return (await refreshOnce(captureAuthSession())) !== null;
  } catch {
    return false;
  }
}

// Refresh failed (revoked / expired / Redis-down fail-closed): drop the
// dead session and send the user to /login instead of leaving them on a
// page where every request silently 401s.
function hardLogout(session: AuthSessionSnapshot, to = "/login"): void {
  if (!isAuthSessionCurrent(session)) return;
  useAppStore.getState().clearAuth();
  if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
    window.location.href = to;
  }
}


async function throwApiError(res: Response, session: AuthSessionSnapshot, deadline: ReturnType<typeof requestDeadline>): Promise<never> {
  const body = await deadline.wait(res.json()).catch(error => { deadline.assertActive(); return {}; });
  assertSession(session);
  // Server's zod errors put the actionable text in `message` ("password:
  // Password must contain uppercase, lowercase, and a number"), not in
  // the top-level `error` ("Validation failed"). Surface the most
  // specific field available so the form shows the real reason.
  const detail =
    body?.message ||
    body?.issues?.[0]?.message ||
    body?.error ||
    `API error: ${res.status}`;
  const closedPass = body?.code === "ACCOUNT_CLOSED" && typeof body.details?.closedAccountToken === "string" ? body.details.closedAccountToken : undefined;
  // Support closed the account while this session was open: end it and say why.
  if (body?.code === "ACCOUNT_CLOSED" && !closedPass && session.token) hardLogout(session, "/login?closed=1");
  const error = new ApiRequestError(res.status, detail, typeof body?.code === "string" ? body.code : undefined, typeof body?.error === "string" ? body.error : undefined, closedPass,
    typeof body?.code === "string" && body.code.startsWith("cost-consent-") ? body.details?.quote : undefined,
    body?.code === "SECOND_STEP_REQUIRED" && typeof body.details?.secondStepHandle === "string" ? body.details.secondStepHandle : undefined);
  error.replayed = (res.headers?.get("Idempotency-Replayed") ?? null) !== null;
  error.errorReason = body?.errorReason;
  if (body?.code === "MEDIA_FAILED") error.mediaReason = body.details?.reason;
  throw error;
}

const AUTH_ROUTES_WITH_SESSION = new Set(["/auth/verify-email/resend", "/auth/security", "/auth/sign-out-everywhere",
  "/auth/second-step/setup", "/auth/second-step/confirm", "/auth/second-step/recovery-codes", "/auth/second-step/off"]);

export async function apiFetch<T>(path: string, options: FetchOptions = {}): Promise<T> {
  return (await apiFetchWithHeaders<T>(path, options)).data;
}

/** Same request pipeline as apiFetch, but also returns the response headers (e.g. X-Next-Cursor). */
export async function apiFetchWithHeaders<T>(path: string, options: FetchOptions = {}): Promise<{ data: T; headers: Headers }> {
  const { paid, ...single } = options;
  if (paid) return payOnce(`${path}\n${paid === true ? options.body ?? "" : paid}`, id => apiFetchWithHeaders<T>(`${path}?once=${id}`, single), options.signal);
  const { token, headers, signal, timeoutMs = 180_000, file, ...rest } = single;
  const session = captureAuthSession();
  const requestLocale = activeRequestLocale();
  // A 401 under /auth/* is a real credential failure, except on the routes there that take the session.
  const usesSession = !path.startsWith("/auth/") || AUTH_ROUTES_WITH_SESSION.has(path);
  if (token && token !== session.token && usesSession) throw new SessionChangedError();

  const deadline = requestDeadline(timeoutMs, signal);
  try {
  deadline.assertActive();
  // `rest.body` is always a string (callers JSON.stringify), so the
  // request can be safely replayed after a token refresh.
  // `credentials: "include"` sends the httpOnly access cookie the API sets
  // under AUTH_COOKIE_MODE. It's behavior-neutral today (bearer keeps priority
  // server-side, and no such cookie exists while the flag is off) and is the
  // prerequisite for the cookie-only auth migration. Placed AFTER `...rest` so
  // it's always applied.
  const doFetch = (bearer?: string) => {
    assertSession(session);
    deadline.assertActive();
    return deadline.wait(fetch(`${API_BASE}${path}`, {
      signal: deadline.signal,
      ...rest,
      credentials: "include",
      headers: localizedHeaders({
        "Content-Type": "application/json",
        // CSRF companion to credentials:"include". Under AUTH_COOKIE_MODE the
        // server requires this custom header on cookie-authed MUTATIONS
        // (csrfOkForCookieAuth) — SameSite=Strict is the first layer, this is the
        // second. Behavior-neutral while the flag is off (bearer auth ignores it).
        // Without it, cookie-mode logout + every mutation 403s (audit #3).
        "X-Requested-With": "XMLHttpRequest",
        ...(bearer && bearer !== COOKIE_SESSION_MARKER && { Authorization: `Bearer ${bearer}` }),
      }, headers, requestLocale),
    }));
  };

  let res = await doFetch(token);
  assertSession(session);

  // 401 on an authenticated call → try one refresh + replay. /auth/*
  // endpoints are excluded: a 401 there is a real credential failure
  // (bad password, dead refresh token), not an expired access token.
  if (res.status === 401 && token && usesSession) {
    const newToken = await deadline.wait(refreshOnce(session));
    assertSession(session);
    if (!newToken) {
      hardLogout(session);
      throw new Error("Session expired — please sign in again.");
    }
    res = await doFetch(newToken);
    assertSession(session);
    if (res.status === 401) {
      // A freshly-minted token was rejected — server-side revocation
      // (kicked from tenant, role change). Don't loop; sign out.
      hardLogout(session);
      throw new Error("Session expired — please sign in again.");
    }
  }

  if (!res.ok) {
    await throwApiError(res, session, deadline);
  }

  if (res.status === 204) return { data: undefined as T, headers: res.headers };
  const data = await deadline.wait(file ? res.blob() as Promise<T> : res.json());
  assertSession(session);
  return { data, headers: res.headers };
  } finally { deadline.dispose(); }
}

// Typed API helpers
export interface TeamSeats {
  state: "team-active" | "team-ending" | "team-grace" | "team-legacy" | "not-team";
  revision: number;
  capacity: number | null;
  hasSeat: boolean;
  canStart: boolean;
  canAssign: boolean;
  monthlyUsdEstimate: number | null;
  /** The two below only for somebody who may manage seats. */
  stripeQuantity?: number | null;
  members?: { id: string; name: string | null; email: string; seat: "active" | "suspended" | "none"; purchaser: boolean }[];
}

export interface OutsideAskCompany { companyId: string; name: string; path: string; active: boolean; grantedAt: string | null }
export type ReviewedControl = "PAUSE" | "RESUME" | "RETRY" | "STOP";
export interface ExternalControlReview {
  reviewId: string;
  type: ReviewedControl;
  targetId: string;
  expiresAt: string;
  platform: string;
  label: string;
  execution: { workflowName: string | null; status: string; startedAt: string | null } | null;
  reasonRequired: boolean;
}

export const api = {
  connectorCost: async (token: string) => parseConnectorCost(await apiFetch<unknown>("/marketplace/free-marks", { token, cache: "no-store" })),
  markConnectorFree: (token: string, id: string, body: { markedFree: boolean; accountRevision: string }) =>
    apiFetch<{ success: boolean }>(`/marketplace/free-marks/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body), token }),
  egressRules: async (token: string) => parseEgressView(await apiFetch<unknown>("/egress-rules", { token })),
  approveEgressRule: (token: string, body: EgressApproval) =>
    apiFetch<{ rule: EgressRule }>("/egress-rules", { method: "POST", body: JSON.stringify(body), token }),
  removeEgressRule: (token: string, id: string) =>
    apiFetch<void>(`/egress-rules/${encodeURIComponent(id)}`, { method: "DELETE", token }),
  compareOptions: async (token: string, companyId: string, signal?: AbortSignal) =>
    parseCompareOptions(await apiFetch<unknown>(`/research/compare/options?companyId=${encodeURIComponent(companyId)}`, {token, signal}), companyId),
  startSelectedCompare: async (token: string, body: CompareRequest, signal?: AbortSignal) => {
    const result = await apiFetch<{id: string; status: string}>("/research/compare/selected", {token, signal, paid: true, method: "POST", body: JSON.stringify(body)});
    if (!result || typeof result.id !== "string" || !result.id || result.status !== "PENDING") throw new Error("Invalid compare start response");
    return result;
  },
  compareSession: async (token: string, id: string, companyId: string, signal?: AbortSignal) =>
    parseCompareSession(await apiFetch<unknown>(`/research/${encodeURIComponent(id)}`, {token, signal}), id, companyId),

  // Auth
  login: (email: string, password: string) =>
    apiFetch<{ token: string; user: any; tenant: any }>("/auth/login", {
      method: "POST", body: JSON.stringify({ email, password }),
    }),
  /** User-initiated sign-out: immediately retire the local session, then
   * best-effort server-side refresh-token revocation (POST /auth/logout). The UI previously only
   * cleared local state, contradicting the security page's "revoke on logout"
   * claim (audit C3). The refresh token is sent in the body so the server can
   * revoke even when this session's ACCESS token has expired — the auth-optional
   * endpoint falls back to it when the bearer is dead (audit #1). Caller handles
   * the redirect. */
  signOut: async (): Promise<void> => {
    const { refreshToken } = useAppStore.getState();
    // Retire the local session before waiting, so pending refreshes cannot revive it.
    useAppStore.getState().clearAuth();
    try {
      await apiFetch("/auth/logout", {
        method: "POST",
        ...(refreshToken ? { body: JSON.stringify({ refreshToken }) } : {}),
      });
    } catch {
      // Offline / already-expired — the local clear still signs the user out.
    }
  },
  /** What the server offers for the security of the sign-in; 404 while everything is off. */
  signInSecurity: (token: string) => apiFetch<{ signOutEverywhere?: boolean }>("/auth/security", { token }),
  /** Ends every session of the account, this one too. The caller clears the local session. */
  signOutEverywhere: (token: string) => apiFetch<{ message: string }>("/auth/sign-out-everywhere", { method: "POST", token }),
  /** Whether the account lets crash reports leave. False until it said yes. */
  crashReports: (token: string) => apiFetch<{ granted: boolean }>("/users/me/crash-reports", { token, cache: "no-store", timeoutMs: 10_000 }),
  setCrashReports: (token: string, granted: boolean) =>
    apiFetch<{ granted: boolean }>("/users/me/crash-reports", { method: "POST", token, timeoutMs: 30_000, body: JSON.stringify({ granted }) }),
  register: (data: { email: string; password: string; name: string; tenantName: string; ref?: string }) =>
    apiFetch<{ token: string; user: any; tenant: any }>("/auth/register", {
      method: "POST", body: JSON.stringify(data),
    }),
  // `credentials: "include"` — the authorize response sets an httpOnly
  // state cookie on the API origin (double-submit CSRF binding, verified
  // at the OAuth callback). The API is cross-origin but same-site
  // (api.braavolabs.com ↔ braavolabs.com), so browsers accept the cookie
  // as long as the fetch carries credentials; CORS already allows it.
  googleAuthUrl: () =>
    apiFetch<{ url: string }>("/auth/google", { credentials: "include" }),
  githubAuthUrl: () =>
    apiFetch<{ url: string }>("/auth/github", { credentials: "include" }),
  appleAuthUrl: () =>
    apiFetch<{ url: string }>("/auth/apple", { credentials: "include" }),
  forgotPassword: (email: string) =>
    apiFetch<{ message: string }>("/auth/forgot-password", {
      method: "POST", body: JSON.stringify({ email }),
    }),
  /** Sends the address check again. Refused with EMAIL_NOT_SENT when the mail did not leave. */
  resendVerifyEmail: (token: string) =>
    apiFetch<{ message: string; alreadyVerified?: boolean }>("/auth/verify-email/resend", { method: "POST", token, timeoutMs: 30_000 }),
  resetPassword: (token: string, password: string) =>
    apiFetch<{ message: string }>("/auth/reset-password", {
      method: "POST", body: JSON.stringify({ token, password }),
    }),

  // Pre-baked starter companies (catalog + 1-click clone). The list
  // endpoint is public — the picker on /companies/new can fetch it
  // without a token, which lets the marketing site preview templates
  // without requiring sign-up.
  starters: {
    list: () => apiFetch<{
      templates: Array<{
        id: string;
        name: string;
        tagline: string;
        emoji: string;
        description: string;
        outcome: string;
        trialCost: number;
        primitives: string[];
        agentCount: number;
        pipelineCount: number;
        pipelineSteps: number;
      }>;
    }>("/starters"),
    clone: (token: string, id: string, name?: string) =>
      apiFetch<{
        company: { id: string; slug: string; name: string };
        agentCount: number;
        pipelineCount: number;
        message: string;
      }>(`/starters/${id}/clone`, {
        method: "POST",
        token,
        body: JSON.stringify(name ? { name } : {}),
      }),
  },

  // Self-service profile + trial state. Trial block is what powers the
  // dashboard banner ("X free runs left — subscribe to keep going") so
  // the FE doesn't need to know about Groq or trial counters at all.
  users: {
    me: (token: string) => apiFetch<{
      id: string;
      email: string;
      emailVerifiedAt: string | null;
      name: string | null;
      avatarUrl: string | null;
      role: string;
      createdAt: string;
      tenant: { id: string; name: string; slug: string; plan: string };
      trial: {
        enabled: boolean;
        used: number;
        limit: number;
        remaining: number;
        exhausted: boolean;
      };
    }>("/users/me", { token }),
    /** Personal data export (JSON document); the caller turns it into a file download. */
    exportMyData: (token: string, cursor: string | null, signal?: AbortSignal) =>
      cursor === null
        // chats: this client knows the lists of EKP-10. A server without them, or with the switch off, ignores it.
        ? apiFetch<unknown>("/users/me/export?paged=1&chats=1", { token, signal, cache: "no-store", redirect: "error" })
        : apiFetch<unknown>("/users/me/export/page", {
            token, signal, cache: "no-store", redirect: "error", method: "POST", body: JSON.stringify({ cursor }),
          }),
    updateMe: (token: string, data: { name: string }) =>
      apiFetch<{ id: string; email: string; name: string | null }>("/users/me", {
        method: "PATCH",
        body: JSON.stringify(data),
        token,
      }),
  },

  // Notification preferences (user-level; shared with the mobile app)
  getNotificationPrefs: (token: string) =>
    // OTO-02: `approvalReminders` is there only while the server has the daily reminder.
    apiFetch<{ approvals: boolean; risks: boolean; runs: boolean; drafts: boolean; approvalReminders?: boolean }>(
      "/devices/notification-prefs",
      { token }
    ),
  updateNotificationPrefs: (
    token: string,
    data: Partial<{ approvals: boolean; risks: boolean; runs: boolean; drafts: boolean; approvalReminders: boolean }>
  ) =>
    apiFetch<{ approvals: boolean; risks: boolean; runs: boolean; drafts: boolean }>(
      "/devices/notification-prefs",
      { method: "PATCH", body: JSON.stringify(data), token }
    ),

  // Dashboard
  health: (token: string) => apiFetch<{
    status: string; activeCompanies: number; activeRuns: number; pendingApprovals: number;
  }>("/dashboard/health", { token }),

  usage: (token: string) => apiFetch<{
    totalRuns: number; completedRuns: number; failedRuns: number; successRate: number;
  }>("/dashboard/usage", { token }),

  finance: (token: string) => apiFetch<{
    totalCostUsd: number; runCount: number; avgCostPerRun: number;
  }>("/dashboard/finance", { token }),

  // Companies
  listCompanies: (token: string) => apiFetch<any[]>("/companies", { token }),
  getCompany: (token: string, id: string) => apiFetch<any>(`/companies/${id}`, { token }),
  pauseCompany: (token: string, id: string) =>
    apiFetch<any>(`/companies/${id}/pause`, { method: "POST", token }),
  resumeCompany: (token: string, id: string) =>
    apiFetch<any>(`/companies/${id}/resume`, { method: "POST", token }),
  buildCompany: (token: string, description: string) =>
    apiFetch<any>("/companies/build", { method: "POST", body: JSON.stringify({ description }), token, timeoutMs: 330_000, paid: true }),
  buildAnswer: (token: string, sessionId: string, answer: string) =>
    apiFetch<any>(`/companies/build/${sessionId}/answer`, { method: "POST", body: JSON.stringify({ answer }), token, paid: true }),
  buildConfirm: (token: string, sessionId: string) =>
    apiFetch<any>(`/companies/build/${sessionId}/confirm`, { method: "POST", token }),

  // BRA-UX-API-02: salt-okur model + yetki + bu ay maliyet dökümü (kaynak olmayan alan null).
  getModelsOverview: (token: string, companyId: string) =>
    apiFetch<ModelsOverview>(`/companies/${encodeURIComponent(companyId)}/models`, { token }),

  // BRA-P0-11d: şirket tek bakış özeti; savunmacı ayrıştırma (bozuk gövde → null, eksik alan → null).
  getCompanySummary: (token: string, companyId: string, signal?: AbortSignal) =>
    apiFetch<unknown>(`/companies/${encodeURIComponent(companyId)}/summary`, { token, signal }).then(parseCompanySummary),

  // Approvals
  listApprovals: (token: string, status = "PENDING") =>
    apiFetch<any[]>(`/approvals?status=${status}`, { token }),
  // `note` is optional: for an INPUT approval (agent ask_user) an APPROVED note
  // is the answer delivered back to the agent; for SPEND it's an audit note.
  decideApproval: (token: string, id: string, decision: "APPROVED" | "REJECTED", note?: string, review?: ControlReview, window?: string) =>
    // `review` (ENT-10): the pinned review of an n8n or Make control, exactly as the list gave it; its text is a `reason`.
    apiFetch<unknown>(`/approvals/${id}/decide`, { method: "POST", body: JSON.stringify(review ? { decision, reason: note, controlReview: review, window } : { decision, note, window }), token })
      .then((result) => parseApprovalDecision(result, decision)),

  /** OTO-02: the card as it is now, and a short window for a yes to exactly that. Decides nothing. 404: the server has no such way for it. */
  openApproval: (token: string, id: string, shown?: string) =>
    apiFetch<unknown>(`/approvals/${encodeURIComponent(id)}/open`, { method: "POST", body: JSON.stringify({ shown }), token, cache: "no-store" }).then((raw) => parseOpened(raw, id)),

  /** EKP-08 w: ordered reviews, read only (404 while ORDERED_REVIEW_GATE is off). */
  orderedReviews: (token: string, signal?: AbortSignal) =>
    apiFetch<unknown>("/pipelines/ordered-reviews", { token, signal, cache: "no-store" }).then(parseReviewList),
  orderedReview: (token: string, runId: string, signal?: AbortSignal) =>
    apiFetch<unknown>(`/pipelines/ordered-reviews/${encodeURIComponent(runId)}/view`, { token, signal, cache: "no-store" }).then(parseReviewView),

  /** BRA-240 PR-B2 — tüm şirketler için "beni bekleyenler" sayıları; gövde `lib/ux-inbox/waiting-count.ts` ile savunmacı ayrıştırılır. */
  waitingCount: (token: string, signal?: AbortSignal) =>
    apiFetch<unknown>("/inbox/waiting-count", { token, signal }),

  // Inbox (BRA-P0-04e) — runs by bucket, approvals grouped by run, run actions, receipt
  inboxRuns: (token: string, bucket: InboxBucket, cursor?: string | null, signal?: AbortSignal) =>
    apiFetch<unknown>(`/runs?bucket=${bucket}&limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token, signal }).then(parseRunsPage).then((page) => stampRuns(page)),
  /** BRA-P0-11a — şirketin işleri (sunucu süzgeci) + kova toplamları (`counts`). */
  companyRuns: (token: string, companyId: string, bucket: InboxBucket, signal?: AbortSignal) =>
    apiFetch<unknown>(`/runs?companyId=${encodeURIComponent(companyId)}&bucket=${bucket}&limit=25`, { token, signal }).then(parseRunsPage).then((page) => stampRuns(page)),
  inboxApprovalGroups: (token: string, cursor?: string | null, signal?: AbortSignal) =>
    apiFetch<unknown>(`/approvals?status=PENDING&groupBy=run&limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token, signal }).then(parseApprovalGroupsPage),
  runAction: (token: string, runId: string, action: "resume" | "retry" | "pause" | "stop") =>
    apiFetch<unknown>(`/runs/${encodeURIComponent(runId)}/${action}`, { method: "POST", body: JSON.stringify({}), token }),
  runReceipt: (token: string, runId: string, signal?: AbortSignal) =>
    apiFetch<JobReceipt>(`/runs/${encodeURIComponent(runId)}/receipt`, { token, signal }),
  /** BRA-UX-05e — koşunun kod değişikliği özeti (salt-okur); yanıt `lib/ux-code/summary.ts` ile savunmacı ayrıştırılır. */
  runCodeSummary: (token: string, runId: string, signal?: AbortSignal) =>
    apiFetch<JobCodeSummary>(`/runs/${encodeURIComponent(runId)}/code-summary`, { token, signal }),

  // Plan kartı (BRA-P0-03c) — POST /jobs/plan (LLM'siz kart) ve POST /jobs/start (onaylı kart → koşu)
  jobPlan: (token: string, message: string, workspaceId?: string, signal?: AbortSignal) =>
    apiFetch<unknown>("/jobs/plan", { method: "POST", body: JSON.stringify(planRequestBody(message, workspaceId)), token, signal, timeoutMs: 60_000 }).then(parsePlanResponse),
  jobStart: (token: string, body: { message: string; workspaceId?: string; planHash: string; idempotencyKey: string; costConsent?: CostConsent }, signal?: AbortSignal) =>
    apiFetch<unknown>("/jobs/start", { method: "POST", body: JSON.stringify(body), token, signal, timeoutMs: 60_000 }).then(parseStartResponse),

  // Drafts
  listDrafts: (token: string, companyId: string) =>
    apiFetch<any[]>(`/drafts?companyId=${companyId}`, { token }),
  updateDraft: (token: string, id: string, data: Record<string, unknown>) =>
    apiFetch<any>(`/drafts/${id}`, { method: "PATCH", body: JSON.stringify(data), token }),

  // Runs
  // The place of work on it is valid for seconds: counted from the question, not from the answer.
  /** The kept picture, sound or video of an agent (`modules/media` on the server), only for the own company. */
  mediaFile: (token: string, id: string, signal?: AbortSignal) =>
    apiFetch<Blob>(`/media/assets/${encodeURIComponent(id)}`, { token, signal, file: true }),
  getRun: (token: string, id: string) => {
    const asked = Date.now();
    return apiFetch<any>(`/runs/${id}`, { token }).then((run) => stampRuns(run, asked));
  },
  /** BRA-P2-05: koşu olay günlüğü (newest first). Ham yanıt döner; ayrıştırma `parseActivity`'de. */
  getRunActivity: (token: string, id: string, limit = 50) =>
    apiFetch<unknown>(`/runs/${encodeURIComponent(id)}/activity?limit=${limit}`, { token }),
  /** `costConsent` only after an approval (MAL-02): without it the body stays exactly `{ input }`. */
  triggerRun: (token: string, pipelineId: string, input = {}, costConsent?: CostConsent) =>
    apiFetch<any>(`/pipelines/${pipelineId}/run`, { method: "POST", body: JSON.stringify({ input, costConsent }), token, paid: JSON.stringify(input) }),

  // Pre-run cost ESTIMATE (range, never exact) using the tenant's configured
  // provider/model. Labelled as an estimate in the UI; live `costUsd` on the
  // run is the source of truth.
  // BRA-455: which apps on their own computer a person lets one step ask for. 404 while it is off.
  getComputerScopes: (token: string, id: string) =>
    apiFetch<ComputerScopes>(`/pipelines/${id}/computer-scope`, { token }),
  setComputerScope: (token: string, id: string, step: string, scope: ComputerScope | null, definition: string) =>
    apiFetch<{ step: string; scope: ComputerScope | null }>(`/pipelines/${id}/computer-scope`,
      { method: "PUT", body: JSON.stringify({ step, scope, definition }), token }),
  pipelineCostEstimate: (token: string, id: string) =>
    apiFetch<{
      stepCount: number;
      provider: string;
      model: string;
      lowUsd: number;
      highUsd: number;
      perStepUsd: number;
      isEstimate: boolean;
      isFree: boolean;
      unknownModel: boolean;
      configured: boolean;
    }>(`/pipelines/${id}/cost-estimate`, { token }),

  // AI-generated plain-language explanation of a FAILED run + a suggested fix.
  // Uses the tenant's own LLM key. UI labels the result as an AI explanation.
  explainRun: (token: string, id: string) =>
    apiFetch<{
      explanation: string;
      suggestedFix: string;
      provider: string;
      model: string;
      generatedByAi: boolean;
    }>(`/runs/${id}/explain`, { method: "POST", token, paid: true }),
  // Mid-run steering — inject operator guidance into a live run; the agent
  // loop drains it on its next turn.
  steerRun: (token: string, runId: string, content: string, targetAgentId?: string) =>
    apiFetch<{ success: boolean; id: string }>(`/runs/${runId}/steer`, {
      method: "POST", body: JSON.stringify({ content, targetAgentId }), token,
    }),

  // Cross-model handoff (E3/T8, plan §2.6) — the HandoffPanel on /runs/[id]
  // drives these. The provider picker is fed by listProviderLinks (the
  // key-masked LIST endpoint T5 added); startHandoff freezes the run's
  // checkpoint; continueHandoff claims the OPEN ledger for a takeover
  // provider (409 CHECKPOINT_PENDING while the live loop hasn't reached a
  // turn boundary yet — the panel surfaces "freezing…" and lets the operator
  // retry); listHandoffs powers the ledger timeline.
  listHandoffs: (token: string, runId: string) =>
    apiFetch<{
      handoffs: Array<{
        id: string;
        runId: string;
        stepIndex: number;
        status: "OPEN" | "CLAIMED" | "COMPLETED" | "FAILED" | "CANCELLED";
        reason: "MANUAL" | "PROVIDER_FAILOVER" | "PROVIDER_EXHAUSTED" | "SESSION_LOST";
        fromProvider: string;
        fromModel: string;
        toProvider: string | null;
        toModel: string | null;
        contextSummary: string | null;
        gitState: unknown | null;
        createdBy: string | null;
        claimedBy: string | null;
        createdAt: string;
        claimedAt: string | null;
        completedAt: string | null;
      }>;
    }>(`/runs/${runId}/handoffs`, { token }),
  startHandoff: (token: string, runId: string, reason?: string) =>
    apiFetch<{
      success: boolean;
      handoffId: string;
      status: string;
      checkpointPending: boolean;
    }>(`/runs/${runId}/handoff`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
      token,
    }),
  continueHandoff: (
    token: string,
    runId: string,
    body: { provider: string; model?: string; baseUrl?: string },
  ) =>
    apiFetch<{
      success: boolean;
      handoffId: string;
      status: string;
      toProvider: string;
      toModel: string;
    }>(`/runs/${runId}/continue`, {
      method: "POST",
      body: JSON.stringify(body),
      token,
    }),
  // Key-masked multi-BYOK provider list (T5 — GET /settings/ai-config/providers).
  // Powers the HandoffPanel takeover-provider picker. keyMasked is "••••abcd"
  // for cloud rows, null for keyless-local (Ollama/LM Studio/Custom).
  listProviderLinks: (token: string) =>
    apiFetch<{
      providers: Array<{
        provider: string;
        model: string;
        isDefault: boolean;
        fallbackOrder: number | null;
        baseUrl: string | null;
        keyMasked: string | null;
      }>;
    }>("/settings/ai-config/providers", { token }),

  // Dashboard extended
  listRuns: (token: string, limit = 50, offset = 0) =>
    apiFetch<{ runs: any[]; total: number }>(`/dashboard/runs?limit=${limit}&offset=${offset}`, { token }).then((page) => stampRuns(page)),
  activityLog: (token: string, limit = 50, offset = 0) =>
    apiFetch<{ logs: any[]; total: number }>(`/dashboard/activity?limit=${limit}&offset=${offset}`, { token }),
  riskEvents: (token: string, limit = 50) =>
    apiFetch<any[]>(`/dashboard/risk-events?limit=${limit}`, { token }),

  // Billing
  billingUsage: (token: string) =>
    apiFetch<{
      plan: string;
      period: { start: string; end: string };
      meters: { metric: string; value: number }[];
      live: { runs: number; toolCalls: number };
    }>("/billing/usage", { token }),
  billingSubscription: (token: string) =>
    apiFetch<{
      plan: string;
      stripeCustomerId: string | null;
      subscription: {
        id: string; status: string; currentPeriodEnd: string; cancelAtPeriodEnd: boolean;
      } | null;
    }>("/billing/subscription", { token }),
  // BRA-274: the entitlement ledger's governing stream (source, expiry, auto-renew); read-only, tenant-scoped by the session.
  billingEntitlement: (token: string) =>
    apiFetch<{
      effectiveTier: string | null;
      provider: string | null;
      expiresAt: string | null;
      autoRenew: boolean | null;
    }>("/billing/iap/entitlement", { token }),
  // The server validates that only INDIVIDUAL/TEAM are saleable. Historical
  // literals remain type-compatible for one release so protected UI WIP can
  // compile; its runtime PLAN_ORDER still emits only the two canonical ids.
  billingCheckout: (
    token: string,
    plan: "INDIVIDUAL" | "TEAM" | "FREE" | "CREATOR" | "PRO" | "BUSINESS" | "ENTERPRISE",
    billingCycle: "monthly" = "monthly",
  ) =>
    apiFetch<{ url: string }>("/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ plan, billingCycle }),
      token,
    }),
  // EK4-04 Team seats; 404 while the server has them switched off.
  teamSeats: (token: string) => apiFetch<TeamSeats>("/billing/seats", { token }),
  changeTeamSeats: (token: string, revision: number, changes: { action: "assign" | "revoke"; userId: string }[]) =>
    apiFetch<TeamSeats & { store: "none" | "ok" | "pending" }>("/billing/seats", { method: "POST", token, body: JSON.stringify({ revision, changes }) }),
  changeTeamSeatQuantity: (token: string, quantity: number, expectedQuantity: number) =>
    apiFetch<{ changed: boolean; quantity: number }>("/billing/seats/quantity", { method: "POST", token, body: JSON.stringify({ quantity, expectedQuantity }) }),
  refreshTeamSeats: (token: string) =>
    apiFetch<TeamSeats & { unread: number }>("/billing/seats/refresh", { method: "POST", token }),
  billingPortal: (token: string) =>
    apiFetch<{ url: string }>("/billing/portal", { method: "POST", token }),

  // Onboarding
  onboardingStatus: (token: string) =>
    apiFetch<{
      completed: boolean;
      progress: number;
      steps: Record<string, boolean>;
    }>("/onboarding/status", { token }),
  createHeroCompany: (token: string, data: { companyName?: string; niche?: string; targetAudience?: string }) =>
    apiFetch<any>("/onboarding/hero-company", { method: "POST", body: JSON.stringify(data), token }),

  // Growth & Referrals
  getReferral: (token: string) =>
    apiFetch<{
      code: string;
      stats: { totalReferred: number; converted: number; rewardsApplied: number };
      referrals: any[];
    }>("/growth/referral", { token }),
  generateReferralCode: (token: string) =>
    apiFetch<{ code: string; id: string }>("/growth/referral/generate", { method: "POST", token }),
  redeemReferral: (token: string, code: string) =>
    apiFetch<{ success: boolean; reward: string }>("/growth/referral/redeem", { method: "POST", body: JSON.stringify({ code }), token }),
  growthStats: (token: string) =>
    apiFetch<any>("/growth/stats", { token }),

  // PQL
  pqlScore: (token: string) =>
    apiFetch<any>("/growth/pql", { token }),

  // Blueprints removed (decision 2026-04-30): users now describe their
  // company end-to-end in plain English; the AI builder writes the
  // agents and pipeline from scratch. Pre-canned templates and
  // marketplace clone are intentionally gone.

  // Dashboard — agent performance
  agentPerformance: (token: string) =>
    apiFetch<{
      agents: Array<{
        agentId: string; agentName: string; role: string; companyName: string;
        totalRuns: number; completedRuns: number; failedRuns: number; successRate: number;
        totalCostUsd: number; avgCostPerRun: number; avgDurationMs: number; totalToolCalls: number;
      }>;
      toolDistribution: Array<{ toolName: string; count: number }>;
      period: { start: string; end: string };
    }>("/dashboard/agent-performance", { token }),

  // Pipeline — from natural language
  createPipelineFromNL: (token: string, companyId: string, description: string, name?: string) =>
    apiFetch<{ pipeline: any; generatedFrom: string; aiModel: string }>(
      "/pipelines/from-natural-language",
      { method: "POST", body: JSON.stringify({ companyId, description, name }), token, paid: true }
    ),

  /** KOD-02: the templates of a code job for the person's own computer; 404 while the server switch is off. */
  codeJobTemplates: (token: string) =>
    apiFetch<{ templates: import("./code-job").CodeJobTemplate[] }>("/pipelines/code-jobs/templates", { token }),
  createCodeJob: (token: string, job: import("./code-job").CodeJobBody) =>
    apiFetch<{ id: string; name: string }>("/pipelines/code-jobs", { method: "POST", body: JSON.stringify(job), token }),

  // Company — delete (archive)
  archiveCompany: (token: string, id: string) =>
    apiFetch<{ success: boolean }>(`/companies/${id}`, { method: "DELETE", token }),

  // Company — activity timeline
  companyActivity: (token: string, companyId: string, limit = 50, offset = 0) =>
    apiFetch<{ logs: any[]; total: number }>(`/companies/${companyId}/activity?limit=${limit}&offset=${offset}`, { token }),

  // Company — nested contacts & deals
  companyContacts: (token: string, companyId: string) =>
    apiFetch<any[]>(`/companies/${companyId}/contacts`, { token }),
  companyDeals: (token: string, companyId: string) =>
    apiFetch<any[]>(`/companies/${companyId}/deals`, { token }),

  // Agents CRUD
  listAgents: (token: string, companyId: string) =>
    apiFetch<any[]>(`/companies/${companyId}/agents`, { token }),
  createAgent: (token: string, companyId: string, data: { name: string; role: string; tools?: string[] }) =>
    apiFetch<any>(`/companies/${companyId}/agents`, { method: "POST", body: JSON.stringify(data), token }),
  updateAgent: (token: string, companyId: string, agentId: string, data: Record<string, unknown>) =>
    apiFetch<any>(`/companies/${companyId}/agents/${agentId}`, { method: "PATCH", body: JSON.stringify(data), token }),
  /** KOD-10: the models that may read finished results; 404 while the server switch is off. */
  secondReaders: (token: string, companyId: string) =>
    apiFetch<{ models: import("./second-read").ReaderModel[] }>(`/companies/${companyId}/second-readers`, { token }),
  deleteAgent: (token: string, companyId: string, agentId: string) =>
    apiFetch<{ success: boolean }>(`/companies/${companyId}/agents/${agentId}`, { method: "DELETE", token }),
  // BRA-UX-05g — "Taslak → Oluştur" (BRA-UX-API-03). Taslak ucu KAYIT YAZMAZ; confirm taslağı kaydeder (LLM çağrısı yok).
  // The one-step compose route answers 410. `confirmed: true` states that a person has seen this exact draft:
  // call composeAgentConfirm only from the button under the shown draft, never right after composeAgentDraft.
  composeAgentDraft: (token: string, companyId: string, description: string) =>
    apiFetch<unknown>(`/companies/${companyId}/agents/compose/draft`, { method: "POST", body: JSON.stringify({ description }), token, paid: true }),
  // The key belongs to this one draft: whoever repeats the request (also the browser by itself) gets the same agent back.
  composeAgentConfirm: (token: string, companyId: string, draft: object) =>
    apiFetch<unknown>(`/companies/${companyId}/agents/compose/confirm`, { method: "POST", body: JSON.stringify({ confirmed: true, draft, idempotencyKey: draftKey(draft) }), token }),

  // Pipeline CRUD
  getPipeline: (token: string, id: string) =>
    apiFetch<any>(`/pipelines/${id}`, { token }),
  /** EKP-08: who can review a step; 404 while the server switch is off. */
  pipelineReviewers: (token: string, id: string) =>
    apiFetch<import("./step-reviewers").ReviewerChoice>(`/pipelines/${id}/reviewers`, { token }),
  updatePipeline: (token: string, id: string, data: Record<string, unknown>) =>
    apiFetch<any>(`/pipelines/${id}`, { method: "PATCH", body: JSON.stringify(data), token }),
  deletePipeline: (token: string, id: string) =>
    apiFetch<{ success: boolean }>(`/pipelines/${id}`, { method: "DELETE", token }),

  // Pipeline revision history (D4) — prior step snapshots from activity_log.
  pipelineRevisions: (token: string, id: string) =>
    apiFetch<{
      revisions: Array<{
        id: string;
        actor: string | null;
        createdAt: string;
        stepCountBefore?: number;
        stepCountAfter?: number;
        steps: Array<{ name: string; agentRole: string; order: number }>;
      }>;
    }>(`/pipelines/${id}/revisions`, { token }),
  restorePipelineRevision: (token: string, id: string, revisionId: string) =>
    apiFetch<any>(`/pipelines/${id}/revisions/restore`, {
      method: "POST",
      body: JSON.stringify({ revisionId }),
      token,
    }),

  // Draft approve/send
  /** `expectedUpdatedAt`: the version the person read; another stored one answers 409 DRAFT_CHANGED and nothing happens. */
  approveDraft: (token: string, id: string, send = false, expectedUpdatedAt?: string) =>
    apiFetch<any>(`/drafts/${id}/approve`, { method: "POST", body: JSON.stringify({ send, expectedUpdatedAt }), token }),

  // Pipelines — list all for tenant
  listPipelines: (token: string, companyId?: string) =>
    apiFetch<any[]>(`/pipelines${companyId ? `?companyId=${companyId}` : ""}`, { token }),

  // Memory search
  searchMemory: (token: string, query: string, companyId?: string) =>
    apiFetch<any[]>("/memory/search", { method: "POST", body: JSON.stringify({ query, companyId }), token }),

  // Webhooks — list company webhooks (derived from activity log)
  companyWebhooks: (token: string, companyId: string) =>
    apiFetch<any[]>(`/companies/${companyId}/webhooks`, { token }),

  // Export
  exportBundle: (token: string, companyId: string, format = "claude-code") =>
    apiFetch<any>(`/export/${companyId}/bundle?format=${format}`, { token }),
  exportClaudeMd: (token: string, companyId: string) =>
    apiFetch<string>(`/export/${companyId}/claude-md`, { token, headers: { Accept: "text/markdown" } }),
  exportSkills: (token: string, companyId: string) =>
    apiFetch<any>(`/export/${companyId}/skills`, { token }),
  /** BRA-P1-07-N3 — pilot paketi (mevcut uç: manifest + sentetik veri). */
  exportMicroApp: (token: string, companyId: string) =>
    apiFetch<unknown>(`/export/${encodeURIComponent(companyId)}/micro-app`, { token }),
  /** EKP-10: answers only to an owner, and only while the server offers it. */
  companyDataAvailable: (token: string, companyId: string) =>
    apiFetch<{ available?: boolean }>(`/export/${encodeURIComponent(companyId)}/data`, { token, cache: "no-store" }),
  companyData: (token: string, companyId: string, cursor: string | null, signal?: AbortSignal) =>
    apiFetch<unknown>(`/export/${encodeURIComponent(companyId)}/data${cursor === null ? "" : "/page"}`, {
      token, signal, cache: "no-store", redirect: "error", method: "POST", body: JSON.stringify(cursor === null ? {} : { cursor }),
    }),
  exportHooks: (token: string, companyId: string) =>
    apiFetch<any>(`/export/${companyId}/hooks`, { token }),

  // Integrations
  listProviders: (token: string) =>
    apiFetch<any[]>("/integrations/providers", { token }),
  listIntegrations: (token: string, companyId: string) =>
    apiFetch<any[]>(`/integrations/${companyId}`, { token }),
  saveIntegration: (token: string, companyId: string, provider: string, credentials: Record<string, string>, label?: string) =>
    apiFetch<any>(`/integrations/${companyId}`, { method: "POST", body: JSON.stringify({ provider, credentials, label }), token }),
  testIntegration: (token: string, companyId: string, provider: string) =>
    apiFetch<any>(`/integrations/${companyId}/test`, { method: "POST", body: JSON.stringify({ provider }), token }),
  deleteIntegration: (token: string, companyId: string, provider: string) =>
    apiFetch<any>(`/integrations/${companyId}/${provider}`, { method: "DELETE", token }),
  missingIntegrations: (token: string, companyId: string) =>
    apiFetch<any>(`/integrations/${companyId}/missing`, { token }),

  // A/B Testing
  listAbTests: (token: string, status?: string) =>
    apiFetch<any[]>(`/ab-tests${status ? `?status=${status}` : ""}`, { token }),
  createAbTest: (token: string, data: { companyId: string; agentId: string; name: string; description?: string; variants: any[] }) =>
    apiFetch<any>("/ab-tests", { method: "POST", body: JSON.stringify(data), token }),
  getAbTest: (token: string, id: string) =>
    apiFetch<any>(`/ab-tests/${id}`, { token }),
  startAbTest: (token: string, id: string) =>
    apiFetch<any>(`/ab-tests/${id}/start`, { method: "PATCH", token }),
  pauseAbTest: (token: string, id: string) =>
    apiFetch<any>(`/ab-tests/${id}/pause`, { method: "PATCH", token }),
  completeAbTest: (token: string, id: string, winnerVariantId?: string) =>
    apiFetch<any>(`/ab-tests/${id}/complete`, { method: "PATCH", body: JSON.stringify({ winnerVariantId }), token }),
  deleteAbTest: (token: string, id: string) =>
    apiFetch<any>(`/ab-tests/${id}`, { method: "DELETE", token }),
  recordAbMetric: (token: string, testId: string, data: { variantId: string; metric: string; value: number; runId?: string }) =>
    apiFetch<any>(`/ab-tests/${testId}/metrics`, { method: "POST", body: JSON.stringify(data), token }),
  abTestResults: (token: string, id: string) =>
    apiFetch<any>(`/ab-tests/${id}/results`, { token }),
  // Apply the winning variant's config to the parent agent. Snapshots
  // the existing agent into AgentVersion first so the promotion is
  // reversible from the agent detail page.
  promoteAbTestWinner: (token: string, id: string) =>
    apiFetch<{
      success: boolean;
      agent: { id: string; name: string };
      snapshotVersion: number;
      promotedFrom: { variantId: string; variantName: string };
    }>(`/ab-tests/${id}/promote-winner`, { method: "POST", token }),

  // Agent Version Control
  listAgentVersions: (token: string, agentId: string) =>
    apiFetch<any[]>(`/agents/${agentId}/versions`, { token }),
  createAgentVersion: (token: string, agentId: string, data?: { label?: string; changeSummary?: string }) =>
    apiFetch<any>(`/agents/${agentId}/versions`, { method: "POST", body: JSON.stringify(data ?? {}), token }),
  getAgentVersion: (token: string, agentId: string, version: number) =>
    apiFetch<any>(`/agents/${agentId}/versions/${version}`, { token }),
  diffAgentVersions: (token: string, agentId: string, v1: number, v2: number) =>
    apiFetch<any>(`/agents/${agentId}/versions/${v1}/diff/${v2}`, { token }),
  rollbackAgent: (token: string, agentId: string, targetVersion: number) =>
    apiFetch<any>(`/agents/${agentId}/rollback`, { method: "POST", body: JSON.stringify({ targetVersion }), token }),

  // Natural Language Agent Editing
  nlEditPreview: (token: string, companyId: string, agentId: string, instruction: string) =>
    apiFetch<any>(`/companies/${companyId}/agents/${agentId}/nl-edit`, { method: "POST", body: JSON.stringify({ instruction }), token, paid: true }),
  nlEditApply: (token: string, companyId: string, agentId: string, updatedConfig: Record<string, any>) =>
    apiFetch<any>(`/companies/${companyId}/agents/${agentId}/nl-edit/apply`, { method: "POST", body: JSON.stringify({ updatedConfig }), token }),

  // Webhook Templates
  listWebhookTemplates: (token: string, category?: string) =>
    apiFetch<any[]>(`/webhooks/templates${category ? `?category=${category}` : ""}`, { token }),
  getWebhookTemplate: (token: string, id: string) =>
    apiFetch<any>(`/webhooks/templates/${id}`, { token }),
  installWebhookTemplate: (token: string, templateId: string, data: { companyId: string; pipelineId: string }) =>
    apiFetch<any>(`/webhooks/templates/${templateId}/install`, { method: "POST", body: JSON.stringify(data), token }),

  // Settings — AI provider (BYOK)
  // The platform deliberately ships without a system Anthropic key.
  // Each tenant configures their own via Settings → AI Provider; the
  // key is stored encrypted (AES-256-GCM + scrypt). Onboarding can gate
  // the first run on hasApiKey === true.
  getAIConfig: (token: string) =>
    apiFetch<{
      provider: string | null;
      model: string | null;
      hasApiKey: boolean;
      supportedProviders: Array<{ provider: string; defaultModel: string; models: string[] }>;
    }>("/settings/ai-config", { token }),
  saveAIConfig: (
    token: string,
    data: { provider: string; model: string; apiKey: string },
  ) =>
    apiFetch<{ success: boolean }>("/settings/ai-config", {
      method: "PUT",
      body: JSON.stringify(data),
      token,
    }),
  /** BRA-P0-06b: yalnız sağlayıcı+model (anahtar gönderilmez; sunucu mevcut anahtarı yeniden kullanır). */
  setDefaultModel: (token: string, data: { provider: string; model: string }) =>
    apiFetch<{ success: boolean }>("/settings/ai-config", { method: "PUT", body: JSON.stringify(data), token }),
  deleteAIConfig: (token: string) =>
    apiFetch<{ success: boolean }>("/settings/ai-config", { method: "DELETE", token }),
  testAIConfig: (token: string) =>
    apiFetch<{ ok: boolean; latencyMs?: number; error?: string }>("/settings/ai-config/test", {
      method: "POST",
      token,
    }),

  // Collaboration / Presence
  collaborationPresence: (token: string) =>
    apiFetch<any[]>("/collaboration/presence", { token }),
  collaborationHeartbeat: (token: string, data: { page?: string; action?: string; userName?: string }) =>
    apiFetch<any>("/collaboration/presence/heartbeat", {
      method: "POST", body: JSON.stringify(data), token,
    }),
  collaborationRoom: (token: string, roomId: string) =>
    apiFetch<any>(`/collaboration/rooms/${encodeURIComponent(roomId)}`, { token }),
  collaborationJoinRoom: (token: string, roomId: string, userName?: string) =>
    apiFetch<any>(`/collaboration/rooms/${encodeURIComponent(roomId)}/join`, {
      method: "POST", body: JSON.stringify({ userName }), token,
    }),
  collaborationLeaveRoom: (token: string, roomId: string) =>
    apiFetch<any>(`/collaboration/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: "POST", body: JSON.stringify({}), token,
    }),
  collaborationActivity: (token: string, limit = 50) =>
    apiFetch<any[]>(`/collaboration/activity?limit=${limit}`, { token }),

  // External automation importer — converts an n8n workflow / Claude
  // routine / OpenClaw bundle / MCP server / generic graph into a
  // Braavolabs Pipeline. Preview returns the would-be result without
  // persisting; commit writes the row.
  importAutomationPreview: (
    token: string,
    body: {
      source: "n8n" | "claude-automation" | "claude-code-routine" | "openclaw" | "nemoclaw" | "mcp" | "generic";
      payload: string;
      name?: string;
      companyId?: string;
    },
  ) =>
    apiFetch<{
      success: boolean;
      preview: { name: string; description?: string; steps: Array<{ id: string; type: string; config: unknown }> };
      droppedNodes: Array<{ id: string; type: string; reason: string }>;
      warnings: string[];
    }>("/automation-imports/preview", {
      method: "POST",
      body: JSON.stringify(body),
      token,
    }),
  importAutomationCommit: (
    token: string,
    body: {
      source: "n8n" | "claude-automation" | "claude-code-routine" | "openclaw" | "nemoclaw" | "mcp" | "generic";
      payload: string;
      name?: string;
      companyId?: string;
    },
  ) =>
    apiFetch<{
      success: boolean;
      pipelineId: string;
      droppedNodes: Array<{ id: string; type: string; reason: string }>;
      warnings: string[];
    }>("/automation-imports", {
      method: "POST",
      body: JSON.stringify(body),
      token,
    }),

  // Redeem the single-use code emitted by the OAuth callback. Returns
  // the full token bundle (access + refresh + user + tenant) so the
  // callback page can populate the auth store without ever seeing
  // bearer tokens in its URL bar.
  exchangeOAuthCode: (code: string) =>
    apiFetch<{
      token: string;
      refreshToken: string;
      user: { id: string; email: string; name: string | null; role: string };
      tenant: { id: string; name: string; slug: string; plan: string };
    }>("/auth/oauth/exchange", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),

  // Enterprise SSO (OIDC) — owner/admin config CRUD. Plan-gated to
  // BUSINESS+ at the API; reads pass through so downgraded tenants
  // can still see their existing config (404 if never set).
  getOidcConfig: (token: string) =>
    apiFetch<{
      issuer: string;
      clientId: string;
      redirectUri: string;
      scopes: string;
      domains: string;
      discoveryUrl: string | null;
      isActive: boolean;
      discoveredAt: string | null;
      hasSecret: boolean;
    } | null>("/sso/oidc", { token }),
  saveOidcConfig: (
    token: string,
    body: {
      issuer: string;
      clientId: string;
      clientSecret?: string;
      redirectUri: string;
      scopes?: string;
      domains?: string;
      discoveryUrl?: string;
      isActive?: boolean;
    },
  ) =>
    apiFetch<{ success: boolean }>("/sso/oidc", {
      method: "PUT",
      body: JSON.stringify(body),
      token,
    }),
  deleteOidcConfig: (token: string) =>
    apiFetch<{ success: boolean }>("/sso/oidc", { method: "DELETE", token }),

  // Month-end spend projection + budget bar (Feature 1).
  spendForecast: (token: string) =>
    apiFetch<{
      periodStart: string;
      periodEnd: string;
      currentSpendUsd: number;
      dailyAverageUsd: number;
      projectedMonthEndUsd: number;
      daysElapsed: number;
      daysRemaining: number;
      budgetUsd: number | null;
      status: "no_budget" | "under_budget" | "nearing_budget" | "over_budget";
      sparkline: Array<{ date: string; costUsd: number }>;
      topToolsByCost: Array<{ toolName: string; costUsd: number; callCount: number }>;
    }>("/billing/forecast", { token }),

  // Set or clear the monthly LLM/integration budget cap. Pass null to
  // clear (back to informational-only mode).
  setMonthlyBudget: (token: string, monthlyBudgetUsd: number | null) =>
    apiFetch<{ success: boolean; monthlyBudgetUsd: number | null }>(
      "/billing/budget",
      {
        method: "PATCH",
        body: JSON.stringify({ monthlyBudgetUsd }),
        token,
      },
    ),

  // External automation connections — connect & monitor an existing
  // n8n / Make / Zapier instance; the backend poller mirrors its executions.
  listExternalConnections: (token: string) =>
    apiFetch<any[]>("/external-connections", { token }),
  createExternalConnection: (
    token: string,
    body: { platform: string; label: string; baseUrl: string; apiKey: string; companyId?: string; pollIntervalSec?: number },
  ) =>
    // F3: response carries the live-validation outcome alongside the row so the
    // UI can confirm the credential actually reached the platform on connect.
    apiFetch<{
      id: string;
      status: string;
      validated: boolean;
      validationError?: string;
      recentRuns?: number;
      [k: string]: unknown;
    }>("/external-connections", { method: "POST", body: JSON.stringify(body), token }),
  patchExternalConnection: (token: string, id: string, patch: { enabled?: boolean; pollIntervalSec?: number; label?: string }) =>
    apiFetch<any>(`/external-connections/${id}`, { method: "PATCH", body: JSON.stringify(patch), token }),
  deleteExternalConnection: (token: string, id: string) =>
    apiFetch<{ success: boolean }>(`/external-connections/${id}`, { method: "DELETE", token }),
  pollExternalConnection: (token: string, id: string) =>
    apiFetch<any>(`/external-connections/${id}/poll`, { method: "POST", token }),
  externalRuns: (token: string, id: string) =>
    apiFetch<any[]>(`/external-connections/${id}/runs`, { token }),
  // Control plane — discover the platform's automations and act on them
  // (trigger / pause / resume). Capabilities ride along on the list response.
  discoverExternalWorkflows: (token: string, id: string) =>
    apiFetch<{ id: string; name: string; active?: boolean }[]>(
      `/external-connections/${id}/workflows`,
      { token },
    ),
  // OTO-02: the key with which the outside program of a connection asks for approvals. It comes back once, with `grantOutsideAsks`.
  outsideAsks: (token: string, id: string) =>
    apiFetch<{ source: string; companies: OutsideAskCompany[] }>(`/external-connections/${id}/asks`, { token }),
  grantOutsideAsks: (token: string, id: string, companyId: string) =>
    apiFetch<{ source: string; path: string; secret: string }>(`/external-connections/${id}/asks`, { method: "POST", body: JSON.stringify({ companyId }), token }),
  revokeOutsideAsks: (token: string, id: string, companyId: string) =>
    apiFetch<{ revoked: true }>(`/external-connections/${id}/asks/revoke`, { method: "POST", body: JSON.stringify({ companyId }), token }),
  // OTO-03: what a pause, resume, retry or stop would do. Sends nothing; the answer is confirmed with its reviewId.
  reviewExternalControl: (token: string, id: string, body: { type: ReviewedControl; targetId: string }) =>
    apiFetch<ExternalControlReview>(`/external-connections/${id}/control/review`, { method: "POST", body: JSON.stringify(body), token }),
  controlExternalConnection: (
    token: string,
    id: string,
    body: { type: "TRIGGER" | ReviewedControl; targetId: string; reviewId?: string; reason?: string },
  ) =>
    apiFetch<{ ok: boolean; detail?: string }>(`/external-connections/${id}/control`, {
      method: "POST",
      body: JSON.stringify(body),
      token,
    }),
};
