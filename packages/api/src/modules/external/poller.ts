/**
 * External-automation poller.
 *
 * Every 30s, finds enabled ExternalConnections that are due (per their
 * pollIntervalSec), decrypts their credentials just-in-time, calls the
 * per-platform adapter, and upserts the returned executions into ExternalRun
 * so the dashboard shows native + imported runs in one pane of glass.
 *
 * Failure-isolated: a single connection erroring sets its status=ERROR +
 * lastError and never throws into the tick loop, so one broken connection
 * can't stall polling for the rest.
 */
import { prisma } from "../../lib/db";
import { closureOfWork } from "../../lib/account-closure";
import { logger } from "../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { pollCredential } from "./webhook";
import { decrypt } from "../../lib/encryption";
import { n8nAdapter } from "./adapters/n8n";
import { makeAdapter } from "./adapters/make";
import { genericAdapter } from "./adapters/generic";
import { retryStopEnabled, runAuthorityEnabled, type ExternalAdapter, type NormalizedExecution } from "./adapters/types";

export const ADAPTERS: Record<string, ExternalAdapter> = {
  N8N: n8nAdapter,
  MAKE: makeAdapter,
  // Zapier has no public task-history read API, so it polls a user-exposed
  // generic JSON endpoint (a Zapier Storage/webhook collector) — same as GENERIC.
  ZAPIER: genericAdapter,
  GENERIC: genericAdapter,
};

/** AAD bound to the row so a DB-dump ciphertext can't be lifted cross-row. */
export const credentialsAad = (tenantId: string, id: string) =>
  `${tenantId}|external_connection|${id}`;

/**
 * Feature F3 — live credential validation at connect time.
 *
 * Make ONE `fetchExecutions` call against the platform with the plaintext key
 * so the onboarding flow can tell the user immediately whether the URL +
 * credential actually work, instead of silently creating a dead connection
 * they only discover is broken minutes later when the poller errors.
 *
 * Returns `{ validated: true, recentRuns }` on success or
 * `{ validated: false, validationError }` on any failure. NEVER throws — a
 * validation failure must not block creating the row (the connection is still
 * saved; the UI just flags its health and the poller will retry on schedule).
 */
export async function validateConnectionCredentials(args: {
  platform: string;
  baseUrl: string;
  apiKey: string;
}): Promise<{ validated: boolean; recentRuns?: number; validationError?: string }> {
  const adapter = ADAPTERS[args.platform];
  if (!adapter) {
    return { validated: false, validationError: `No adapter for platform ${args.platform}` };
  }
  try {
    const { executions } = await adapter.fetchExecutions({
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      cursor: null,
    });
    return { validated: true, recentRuns: executions.length };
  } catch (err) {
    return { validated: false, validationError: (err as Error).message.slice(0, 300) };
  }
}

interface PollableConnection {
  id: string;
  tenantId: string;
  platform: string;
  baseUrl: string;
  encryptedCredentials: string;
  cursor: string | null;
}

// Manual refresh and the scheduled sweep share the same in-process admission
// point. The DB upsert alone does not prevent duplicate provider requests.
const activePolls = new Map<string, Promise<void>>();

export function pollConnection(conn: PollableConnection): Promise<void> {
  const active = activePolls.get(conn.id);
  if (active) return active;
  const pending = pollConnectionImpl(conn).finally(() => {
    if (activePolls.get(conn.id) === pending) activePolls.delete(conn.id);
  });
  activePolls.set(conn.id, pending);
  return pending;
}

async function pollConnectionImpl(conn: PollableConnection): Promise<void> {
  const adapter = ADAPTERS[conn.platform];
  if (!adapter) {
    await prisma.externalConnection.update({
      where: { id: conn.id },
      data: { status: "ERROR", lastError: `No adapter for platform ${conn.platform}`, lastPolledAt: new Date() },
    });
    return;
  }

  let apiKey: string;
  try {
    apiKey = decrypt(pollCredential(conn.encryptedCredentials), credentialsAad(conn.tenantId, conn.id));
  } catch {
    await prisma.externalConnection.update({
      where: { id: conn.id },
      data: { status: "ERROR", lastError: "Credential decryption failed", lastPolledAt: new Date() },
    });
    return;
  }

  try {
    const { executions, cursor } = await runWithTenant(conn.tenantId, () => adapter.fetchExecutions({
      baseUrl: conn.baseUrl,
      apiKey,
      cursor: conn.cursor,
    }));

    for (const ex of executions) {
      try {
        await upsertExternalRun(conn.id, ex);
      } catch (err) {
        // OTO-03: the platform names another workflow for a known execution. Only that row stays as it was.
        if (!workflowChanged(err)) throw err;
        logger.warn({ connectionId: conn.id, externalId: ex.externalId }, "External execution names another workflow; not stored");
      }
    }

    await prisma.externalConnection.update({
      where: { id: conn.id },
      data: {
        status: "ACTIVE",
        lastError: null,
        lastPolledAt: new Date(),
        ...(cursor ? { cursor } : {}),
      },
    });
    logger.info(
      { connectionId: conn.id, platform: conn.platform, count: executions.length },
      "External connection polled",
    );
  } catch (err) {
    await prisma.externalConnection.update({
      where: { id: conn.id },
      data: { status: "ERROR", lastError: (err as Error).message.slice(0, 500), lastPolledAt: new Date() },
    });
  }
}

/** The refusal of the database guard (migration 20261223000100_external_run_workflow_id). */
const workflowChanged = (err: unknown) => err instanceof Error && err.message.includes("external workflow changed");

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/**
 * Mirror one provider execution. `finishedObservedAt` (OTO-01) is OUR server time
 * of the first poll that saw this run in a final state with its current finish
 * time; never taken from the provider. Kept while later polls report the same
 * final finish time; cleared when the run is not final (e.g. an n8n run waiting
 * with a stop time) and re-stamped when the provider reports a different finish
 * time, so a run that really finishes later is judged against when we saw that.
 * Health uses it so a provider clock running ahead cannot make a success look
 * younger than it is. A run mirrored before this column existed is stamped at
 * the first poll after deploy that still returns it (not its true first sighting).
 */
export async function upsertExternalRun(connectionId: string, ex: NormalizedExecution, now = new Date()): Promise<void> {
  // An unparseable provider time is no time (never a stamp of our own).
  const time = (v?: string) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  };
  const startedAt = time(ex.startedAt);
  const finishedAt = time(ex.finishedAt);
  const where = { connectionId_externalId: { connectionId, externalId: ex.externalId } };
  const final = finishedAt != null && TERMINAL.has(ex.status);
  const prev = final
    ? await prisma.externalRun.findUnique({ where, select: { finishedAt: true, finishedObservedAt: true } })
    : null;
  const kept = prev?.finishedObservedAt && prev.finishedAt?.getTime() === finishedAt!.getTime()
    ? prev.finishedObservedAt : null;
  const finishedObservedAt = final ? kept ?? now : null;
  await prisma.externalRun.upsert({
    where,
    create: {
      connectionId,
      externalId: ex.externalId,
      workflowId: ex.workflowId ?? null,
      workflowName: ex.workflowName ?? null,
      status: ex.status,
      startedAt,
      finishedAt,
      finishedObservedAt,
      raw: (ex.raw ?? undefined) as any,
    },
    update: {
      status: ex.status,
      // An answer without the id does not erase a known one.
      ...(ex.workflowId ? { workflowId: ex.workflowId } : {}),
      // Nor does an answer without a name, while the n8n controls are in use (n8n names are looked up apart).
      workflowName: ex.workflowName ?? (retryStopEnabled() || runAuthorityEnabled("N8N") ? undefined : null),
      finishedAt,
      finishedObservedAt,
      raw: (ex.raw ?? undefined) as any,
    },
  });
}

let timer: ReturnType<typeof setInterval> | null = null;
let activeTick: Promise<void> | null = null;
let sweepAfterId: string | undefined;
let pollerEpoch = 0;
const PAGE_SIZE = 100;
const MAX_SCAN_PER_TICK = 1000;
const MAX_POLLS_PER_TICK = 100;

async function tick(): Promise<void> {
  if (activeTick) return activeTick;
  // BR-P0-004: polls every enabled connection across all tenants.
  const pending = runWithoutTenant("cron:external-poller", () => tickImpl(pollerEpoch));
  activeTick = pending;
  try {
    await pending;
  } finally {
    if (activeTick === pending) activeTick = null;
  }
}

async function tickImpl(epoch: number): Promise<void> {
  const now = Date.now();
  let scanned = 0;
  let polled = 0;
  while (scanned < MAX_SCAN_PER_TICK && polled < MAX_POLLS_PER_TICK && epoch === pollerEpoch) {
    // Stable keyset traversal also visits rows after a not-yet-due first page.
    // Keep the cursor across bounded ticks; do not restart at the first 100.
    const conns = await prisma.externalConnection.findMany({
      where: { enabled: true, ...(sweepAfterId ? { id: { gt: sweepAfterId } } : {}) },
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
    });
    if (epoch !== pollerEpoch) return;
    if (conns.length === 0) {
      sweepAfterId = undefined;
      return;
    }
    for (const c of conns) {
      if (epoch !== pollerEpoch) return;
      sweepAfterId = c.id;
      scanned++;
      if (!c.lastPolledAt || now - c.lastPolledAt.getTime() >= c.pollIntervalSec * 1000) {
        polled++;
        // Nothing is polled for a workspace in which every account is closed.
        await closureOfWork(c.tenantId).then((closed) => (closed ? undefined : pollConnection(c))).catch((err) =>
          logger.warn({ connectionId: c.id, err }, "pollConnection threw (isolated)"),
        );
      }
      if (scanned >= MAX_SCAN_PER_TICK || polled >= MAX_POLLS_PER_TICK) return;
    }
    if (conns.length < PAGE_SIZE) {
      sweepAfterId = undefined;
      return;
    }
  }
}

/** Start the 30s poll loop. Call once on server startup. */
export function initExternalPoller(): void {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch((err) => logger.error({ err }, "External poller tick failed"));
  }, 30_000);
  logger.info("External automation poller initialized (30s tick)");
}

export function stopExternalPoller(): void {
  pollerEpoch++;
  sweepAfterId = undefined;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
