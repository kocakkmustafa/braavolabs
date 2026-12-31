/**
 * Crash reports of the browser. The SDK is loaded and started only after the account said yes (GET /users/me/crash-reports),
 * so a page without that yes never touches it. Before each report the account is asked again: a yes taken back on another
 * device counts here too. What a report holds is decided by `faultOnly`, the same as on the server.
 */
import { api } from "./api";
import { captureAuthSession, isAuthSessionCurrent, useAppStore, type AuthSessionSnapshot } from "./store";

const DSN = process.env.NEXT_PUBLIC_SENTRY_DSN;
/** Errors are caught and named with these; the others record what a person does or which device and page it was. */
const INTEGRATIONS = new Set([
  "InboundFilters", "FunctionToString", "BrowserApiErrors", "GlobalHandlers", "LinkedErrors", "Dedupe", "NextjsClientStackFrameNormalization",
]);
/** A page that fails in a loop does not ask the server without end. */
const MOST_PER_PAGE = 20;

/** The session whose account said yes. Null: nothing is reported. */
let reporting: AuthSessionSnapshot | null = null;
/** Counts every start and stop, so that a slow answer from before does not start again what was stopped. */
let turn = 0;
let asking: Promise<boolean> | null = null;
let started: Promise<void> | null = null;
let left = MOST_PER_PAGE;

const holds = (session: AuthSessionSnapshot | null) => session !== null && reporting === session && isAuthSessionCurrent(session);

/** The yes that is stored now. No answer is a no. */
async function granted(): Promise<boolean> {
  const { token } = useAppStore.getState();
  if (!token) return false;
  try {
    return (await api.crashReports(token)).granted === true;
  } catch {
    return false;
  }
}

async function mayLeave(): Promise<boolean> {
  const session = reporting;
  if (!holds(session) || left <= 0) return false;
  left -= 1;
  asking ??= granted().finally(() => { asking = null; });
  return (await asking) && holds(session);
}

async function start(): Promise<void> {
  const [Sentry, { clearToSend, faultOnly, REPORTS_ONLY, sendOnlyCleared }] = await Promise.all([import("@sentry/nextjs"), import("@ai-company-os/core")]);
  sendOnlyCleared(Sentry.init({
    ...REPORTS_ONLY,
    dsn: DSN,
    release: process.env.NEXT_PUBLIC_SENTRY_RELEASE,
    environment: process.env.NODE_ENV,
    integrations: (defaults) => defaults.filter(({ name }) => INTEGRATIONS.has(name)),
    beforeBreadcrumb: () => null,
    beforeSendTransaction: () => null,
    async beforeSend(event) {
      try {
        return (await mayLeave()) ? clearToSend(faultOnly(event)) : null;
      } catch {
        return null; // the SDK would report a fault of this hook past the hook
      }
    },
  }));
}

/** The account of this session said yes. */
export async function allowCrashReports(session: AuthSessionSnapshot): Promise<void> {
  if (!DSN || !isAuthSessionCurrent(session)) return;
  turn += 1;
  reporting = session;
  try {
    await (started ??= start());
  } catch {
    started = null; // the file of the SDK did not load: nothing is reported, the next yes tries again
  }
}

/** Takes effect at once, also for a report that is waiting for its answer. */
export function stopCrashReports(): void {
  turn += 1;
  reporting = null;
}

/** For a session that begins in this page: reports only if its account said yes earlier. */
export async function followCrashReports(): Promise<void> {
  stopCrashReports();
  if (!DSN) return;
  const mine = turn;
  const session = captureAuthSession();
  if ((await granted()) && mine === turn) await allowCrashReports(session);
}

/** The person changes the setting. Answers with what the account holds now. */
export async function changeCrashReports(token: string, granted: boolean): Promise<boolean> {
  const session = captureAuthSession();
  // Off here before the server has answered, and off here even if it does not.
  if (!granted) stopCrashReports();
  const stored = (await api.setCrashReports(token, granted)).granted === true;
  if (granted && stored) void allowCrashReports(session);
  return stored;
}
