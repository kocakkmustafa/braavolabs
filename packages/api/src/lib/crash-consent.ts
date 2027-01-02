/**
 * Whether the report of a fault may leave this server.
 *
 * A fault that belongs to a person is reported only with the yes stored for their account, read at that moment, so a yes
 * taken back counts from the next fault on. A fault that belongs to somebody we cannot name is not reported at all. What is
 * left are the server's own faults, and no report holds anything about a person (`faultOnly` in @ai-company-os/core).
 *
 * Loaded before express and the database (index.ts), so both are imported only when a fault is looked at.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Request } from "express";
import { currentTenantContext, runWithTenant } from "./tenant-context";

/**
 * The work a fault came from: a request, or a job of a queue (null: a job that is not known any more).
 * `server`: a fault of a service behind the server, whoever's request met it. Only for an error made from fixed words.
 */
export type FaultSource = { req: Request } | { job: { data?: unknown } | null } | { server: true };

const working = new AsyncLocalStorage<FaultSource>();

/** Runs `fn` so that a fault nobody caught can still be traced to this request or job. */
export const withFaultSource = <T>(source: FaultSource, fn: () => T): T => working.run(source, fn);

export const currentFaultSource = (): FaultSource | undefined => working.getStore();

/** Header, query and body fields that name a person, who is signed in some other way than through `req.auth` or not yet. */
const CREDENTIAL = /e-?mail|token|ticket|api-?key|handle|caller|credential|secret|^(?:proxy-)?authorization$/i;
/** Signing in and signing up: there is a person, and no account yet that could be asked. */
const SIGN_IN = /^\/api\/v1\/(?:auth|sso)(?:[/?]|$)/i;
const SESSION_COOKIE = /(?:^|;\s*)bv_(?:access|refresh)_token=/;

function hasPerson(req: Request): boolean {
  const names = [req.headers, req.query, req.body].flatMap((part: unknown) =>
    part && typeof part === "object" && !Buffer.isBuffer(part) ? Object.keys(part) : []);
  return SIGN_IN.test(req.originalUrl) || names.some((name) => CREDENTIAL.test(name)) || SESSION_COOKIE.test(req.headers.cookie ?? "");
}

/** Work bound to a workspace, and every job of a queue, belongs to somebody. */
function belongsToSomebody(): boolean {
  const context = currentTenantContext();
  return context?.kind === "tenant" || (context?.kind === "system" && context.reason.startsWith("worker:"));
}

let loaded: Promise<typeof import("./db")> | undefined;
const database = async () => (await (loaded ??= import("./db"))).prisma;

// While the database is slow or away every fault would wait for its answer. Above this number a report is dropped instead.
const MOST_AT_ONCE = 20;
let reading = 0;

async function saidYes(tenantId: string, find: () => Promise<string | null | undefined>): Promise<boolean> {
  if (reading >= MOST_AT_ONCE) return false;
  reading += 1;
  try {
    return await runWithTenant(tenantId, async () => {
      const userId = await find();
      if (!userId) return false;
      return await (await database()).crashReportConsent.findFirst({ where: { userId, tenantId }, select: { userId: true } }) !== null;
    });
  } catch {
    return false; // not read is not a yes
  } finally {
    reading -= 1;
  }
}

/** True at once for a fault of the server itself, false for somebody unknown, a promise where an account has to be asked. */
export function mayReport(source: FaultSource | undefined): boolean | Promise<boolean> {
  if (source && "server" in source) return true;
  if (source && "req" in source) {
    const { auth } = source.req;
    if (auth) return saidYes(auth.tenantId, async () => auth.userId);
    return !hasPerson(source.req) && !belongsToSomebody();
  }
  if (source) {
    // A run belongs to the person who started it. Any other job is a job for a workspace, with no person to ask.
    const { runId, tenantId } = (source.job?.data ?? {}) as { runId?: unknown; tenantId?: unknown };
    if (typeof runId !== "string" || typeof tenantId !== "string") return false;
    return saidYes(tenantId, async () =>
      (await (await database()).run.findFirst({
        where: { id: runId, pipeline: { company: { tenantId } } }, select: { ownerUserId: true } }))?.ownerUserId);
  }
  return !belongsToSomebody();
}
