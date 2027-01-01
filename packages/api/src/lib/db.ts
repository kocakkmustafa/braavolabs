import { Prisma, PrismaClient } from "@prisma/client";
import { currentTenantContext } from "./tenant-context";
import { resolveTenantBinding } from "./tenant-binding";
import { env } from "../config/env";

/**
 * Interactive-transaction budget for the RLS wrapper (both the auto-wrap and
 * tenantTx). Generous by default so wrapping every op in a transaction does not
 * newly impose Prisma's tight 5s/2s interactive-tx defaults on queries that
 * previously had no app-side ceiling (see env.ts DB_TX_TIMEOUT_MS). Callers may
 * still override per-tenantTx via its `options`.
 */
const TX_OPTIONS = { timeout: env.DB_TX_TIMEOUT_MS, maxWait: env.DB_TX_MAXWAIT_MS } as const;

/**
 * Prisma client with reliable RLS binding (RLS-real).
 *
 * PostgreSQL Row-Level Security reads `current_setting('app.tenant_id')`, which
 * is a PER-CONNECTION session variable. Under Prisma's connection pool the
 * connection that runs `set_config` is NOT guaranteed to be the connection a
 * later query runs on, so a middleware-level `set_config` is unreliable — RLS
 * silently fails open (or, worse, a stale value hides a tenant's own rows).
 *
 * The fix: bind the variable on the SAME connection as the query. Every model
 * operation issued on the exported `prisma` client is transparently wrapped in
 * a batched transaction `[ set_config(app.tenant_id, tenantId, TRUE), <op> ]`
 * (Prisma's official RLS-extension pattern) so the variable and the query share
 * one connection. `TRUE` (is_local) scopes the variable to that transaction, so
 * it dies with the transaction and can never leak to another pooled request —
 * eliminating the stale-value hazard entirely.
 *
 * Multi-statement work (interactive/array transactions) can't be auto-wrapped
 * one-op-at-a-time (that would start a transaction per statement). Those call
 * sites use `tenantTx()` instead, which sets the variable as the first
 * statement of the SAME transaction and hands the caller a `tx` client whose
 * operations run on that connection — so the whole unit is RLS-bound too.
 *
 * When a path is EXPLICITLY system-scoped (`runWithoutTenant` — workers, cron
 * sweeps, signature-verified webhooks, pre-auth routes, maintenance scripts)
 * both paths pass through unwrapped: `current_tenant_id()` is NULL and the
 * policies allow the query.
 *
 * When a path declared NOTHING at all, both paths now THROW (BR-P0-004 slice
 * 3). That case used to be indistinguishable from the one above and was
 * therefore fail-OPEN: a route that forgot to establish context queried with
 * RLS silently disabled. See lib/tenant-binding.ts; TENANT_CONTEXT_FAIL_CLOSED
 * restores the old behavior without a rollback.
 */

/**
 * BRA-112 (RLS Phase 2). True when this call runs on a path that declared
 * itself system-scoped (`runWithoutTenant`) AND the deployment has switched on
 * RLS_BIND_SYSTEM_SCOPE. Then the connection also carries `app.system_scope =
 * 'on'` (per transaction, like app.tenant_id), which the policies' `rls_open()`
 * accepts even when the database-side switch `app.rls_fail_closed` is on. An
 * UNMARKED path never gets it: it stays shut once the database is fail-closed.
 * Off by default, so merging this changes no query; turn it on BEFORE the
 * database flip (policy side and order: packages/db/docs/rls-phase2.md). Raw `$queryRaw`/`$executeRaw` and a bare
 * `prisma.$transaction` never pass this hook; see the note at RLS_BIND_SYSTEM_SCOPE in config/env.ts.
 */
function bindsSystemScope(): boolean {
  return env.RLS_BIND_SYSTEM_SCOPE === true && currentTenantContext()?.kind === "system";
}

/**
 * The same connection URL with PostgreSQL's JIT off. As a restricted role, whose queries carry the row-security policies, the
 * server spends longer compiling some reads (the activity list) than running them. Set on the connection, so that it
 * holds for every role and survives a restore. Only `options` changes, as text: what it already carries stays (a row-security
 * setting, for example), and so does every other character. Do not rebuild the URL with URLSearchParams: it writes a space as `+`.
 */
export function withoutJit(url: string): string {
  const off = "-c%20jit%3Doff";
  const address = url.trimEnd();
  const start = address.indexOf("?");
  if (start === -1) return `${address}?options=${off}`;
  const query = address.slice(start + 1);
  const withOff = /(^|&)options=/.test(query)
    ? query.replace(/(^|&)(options=[^&]*)/g, `$1$2%20${off}`)
    : `${query}${query ? "&" : ""}options=${off}`;
  return `${address.slice(0, start)}?${withOff}`;
}

// Many unit tests mock `env` without a URL; then Prisma reads DATABASE_URL itself.
const datasourceUrl = env.DATABASE_URL ? withoutJit(env.DATABASE_URL) : undefined;

// The URL belongs to the client it was made with: when a reload brings another one, the kept client is not used again.
// A client that somebody else put there (a test) has no URL noted and is taken as it is.
const globalForPrisma = globalThis as unknown as { basePrisma?: PrismaClient; basePrismaUrl?: string };

/**
 * The raw, un-extended client. Used INTERNALLY for the transaction wrapping
 * (its `tx` clients are un-extended, so operations inside a `tenantTx` don't
 * re-enter the extension and start a nested transaction). Do NOT import this in
 * feature code — always use `prisma` (auto-RLS) or `tenantTx` (multi-statement).
 */
const base =
  globalForPrisma.basePrisma && (globalForPrisma.basePrismaUrl ?? datasourceUrl) === datasourceUrl
    ? globalForPrisma.basePrisma
    : new PrismaClient({
        datasourceUrl,
        log: process.env.NODE_ENV === "development" ? ["query", "error", "warn"] : ["error"],
      });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.basePrisma = base;
  globalForPrisma.basePrismaUrl = datasourceUrl;
}

/**
 * The RLS-bound client. Single model operations are auto-wrapped so the tenant
 * variable is set on the same connection. Reads/writes are otherwise identical.
 */
export const prisma = base.$extends({
  name: "rls-tenant-binding",
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        // BR-P0-004 slice 3: an unmarked path is now an ERROR rather than a
        // silent unwrapped query. See lib/tenant-binding.ts.
        const binding = resolveTenantBinding(currentTenantContext(), {
          failClosed: env.TENANT_CONTEXT_FAIL_CLOSED,
          model: model as string,
          operation: operation as string,
        });
        if (binding.mode === "passthrough" && !bindsSystemScope()) return query(args);
        // Prisma reports `model` in PascalCase ("Company", "UserAIConfig"); the
        // client delegate is camelCase ("company", "userAIConfig").
        const delegateName = (model as string).charAt(0).toLowerCase() + (model as string).slice(1);
        if (binding.mode === "passthrough") {
          // BRA-112: an explicitly system-scoped path (runWithoutTenant) declares
          // `app.system_scope` on the same connection, so the policies still let
          // it through once the database-side fail-closed switch is on.
          return base.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('app.system_scope', 'on', true)`;
            const delegate = (tx as Record<string, any>)[delegateName];
            return delegate[operation as string](args);
          }, TX_OPTIONS);
        }
        const tenantId = binding.tenantId;
        // Bind the tenant on the SAME connection as the query. An interactive
        // transaction pins one connection; we set_config on it, then RE-DISPATCH
        // the operation on that transaction client (`tx`). NOTE: the array form
        // `$transaction([set_config, query(args)])` does NOT work — `query(args)`
        // executes on the client's own pooled connection, not the transaction's,
        // so the variable never reaches it (verified against real Postgres:
        // it silently failed open). Re-dispatching on `tx` is what actually binds.
        return base.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
          // `tx` is an un-extended client → this does not re-enter the extension.
          const delegate = (tx as Record<string, any>)[delegateName];
          return delegate[operation as string](args);
        }, TX_OPTIONS);
      },
    },
  },
});

/**
 * Run a multi-statement unit (what used to be `prisma.$transaction(async tx =>
 * …)`) with RLS bound. Sets `app.tenant_id` as the first statement of the
 * transaction, then runs `fn(tx)` on that same connection. The `tx` is an
 * un-extended client, so operations inside never re-wrap. Passes through
 * without set_config on an explicitly system-scoped path, and REJECTS on an
 * unmarked one (BR-P0-004 slice 3).
 */
export function tenantTx<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel },
): Promise<T> {
  // Same fail-closed rule as the auto-wrap above — a multi-statement unit from
  // an unmarked path is exactly as unsafe as a single one.
  //
  // Resolved inside the promise chain deliberately: this function is declared
  // to return Promise<T>, and a SYNCHRONOUS throw would bypass a caller's
  // `.catch()` and surface as an uncaught exception instead of a rejection.
  let binding: ReturnType<typeof resolveTenantBinding>;
  try {
    binding = resolveTenantBinding(currentTenantContext(), {
      failClosed: env.TENANT_CONTEXT_FAIL_CLOSED,
      operation: "tenantTx",
    });
  } catch (err) {
    return Promise.reject(err);
  }
  // Decided at call time, like `binding`: the async context is read here, not inside the
  // transaction callback (where a broken async chain would silently drop the scope).
  const bindSystem = binding.mode !== "bind" && bindsSystemScope();
  return base.$transaction(async (tx) => {
    if (binding.mode === "bind") {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${binding.tenantId}, true)`;
    } else if (bindSystem) {
      await tx.$executeRaw`SELECT set_config('app.system_scope', 'on', true)`;
    }
    return fn(tx);
    // Caller options win, but default to the generous RLS budget (not Prisma's
    // 5s/2s) so a multi-statement unit isn't newly starved of time.
  }, { ...TX_OPTIONS, ...options });
}
