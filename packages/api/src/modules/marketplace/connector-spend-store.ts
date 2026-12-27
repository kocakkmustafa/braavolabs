/**
 * ENT-06 d (BRA-489): the running cost of a connector install, in `tenant_connector_spend`. This file is the only reader and writer.
 *
 * Every reader uses the new table. The writer moves behind CONNECTOR_SPEND_TABLE (default OFF): off, it raises the old column
 * `tenant_connectors.spend_usd` and a database trigger carries the difference over; on, it raises the new table only. Never both:
 * the trigger would count the amount twice. The rollout and the way back are in connector-spend.md.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import type { ToolMeta } from "../agent/registry";
import { SPEND_ACTION } from "../approval/paid-spend";
import { connectorCallCeilingUsd } from "./connector-spend";

type Tx = Prisma.TransactionClient;

export function connectorSpendTableEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CONNECTOR_SPEND_TABLE === "true";
}

/**
 * What the installs have spent, by install id. The table's policy shows nothing without a tenant, and queue workers run without
 * one, so the read binds it itself; a caller with a transaction binds its own.
 */
export async function readConnectorSpend(tenantId: string, installationIds: string[], tx?: Tx): Promise<Map<string, Prisma.Decimal>> {
  if (installationIds.length === 0) return new Map();
  const query = { where: { tenantId, installationId: { in: installationIds } }, select: { installationId: true, spendUsd: true } };
  const rows = tx ? await tx.tenantConnectorSpend.findMany(query)
    : await runWithTenant(tenantId, async () => await prisma.tenantConnectorSpend.findMany(query));
  return new Map(rows.map(row => [row.installationId, row.spendUsd]));
}

/** Every install has a row. One that cannot be seen is not "nothing spent": it counts as every cap reached. */
export function connectorSpentUsd(spend: ReadonlyMap<string, Prisma.Decimal>, installationId: string): number {
  const amount = Number(spend.get(installationId) ?? Number.NaN);
  return Number.isNaN(amount) ? Number.POSITIVE_INFINITY : amount;
}

export async function addConnectorSpend(tenantId: string, installationId: string, costUsd: number): Promise<void> {
  const spendUsd = { increment: costUsd };
  await runWithTenant(tenantId, async () => {
    if (connectorSpendTableEnabled()) {
      await prisma.tenantConnectorSpend.update({ where: { installationId, tenantId }, data: { spendUsd, updatedAt: new Date() } });
    } else {
      await prisma.tenantConnector.update({ where: { id: installationId, tenantId }, data: { spendUsd } });
    }
  });
}

/** Errors after which nothing was written: no connection yet, no free connection, transaction expired, deadlock. */
const NOT_WRITTEN = new Set(["P1001", "P1002", "P2024", "P2028", "P2034"]);

/**
 * ENT-06 e: the cost of a call that ran. A write that surely did not happen is tried once more (after a lost answer it may have
 * happened, and would count twice). Otherwise the amount goes to the activity log, so money is never lost without a trace.
 * Never throws: the call already ran.
 */
export async function recordConnectorCost(tenantId: string, installationId: string, costUsd: number): Promise<void> {
  try {
    await addConnectorSpend(tenantId, installationId, costUsd).catch((err: unknown) => {
      if (!NOT_WRITTEN.has(String((err as { code?: unknown } | null)?.code))) throw err;
      return addConnectorSpend(tenantId, installationId, costUsd);
    });
  } catch (err) {
    logger.error({ installationId, costUsd, err: err instanceof Error ? err.name : "unknown" }, "Connector cost could not be recorded");
    await runWithTenant(tenantId, async () => await prisma.activityLog.create({ data: {
      tenantId, actor: "system", action: "mcp.cost.unrecorded", resource: "tenant_connector", resourceId: installationId, details: { costUsd },
    } })).catch(() => undefined);
  }
}

const CAP_REACHED = "the spend cap of this connector is reached; the action was not run";

/** The price of one priced install, kept current for the tools that share it. */
export function livePrice(tenantId: string, installationId: string, ceilingUsd: number): { ceilingUsd: number; connector: NonNullable<ToolMeta["connector"]> } {
  const price = {
    ceilingUsd,
    connector: {
      installationId,
      refresh: async (): Promise<string | null> => {
        const install = await runWithTenant(tenantId, async () => await prisma.tenantConnector.findFirst({
          where: { id: installationId, tenantId, isEnabled: true }, select: { spendCapUsd: true },
        }));
        const spent = connectorSpentUsd(await readConnectorSpend(tenantId, [installationId]), installationId);
        const now = install && connectorCallCeilingUsd(install, spent);
        if (now === null) return "this connector no longer has a spend cap; the action was not run";
        if (now <= 0) return CAP_REACHED;
        price.ceilingUsd = now;
        return null;
      },
    },
  };
  return price;
}

/** Longer than any connector call takes: a call whose result was never written holds its install back only this long. */
export const CONNECTOR_CALL_OPEN_MS = 10 * 60_000;

/**
 * ENT-06 e: the last look at an install inside the reservation transaction. A call may cost all that is left of the cap, so an install
 * has one paid call open at a time. The spend row stays locked until the commit: a second reservation waits here and then sees the first.
 */
export async function installRefusal(tx: Tx, a: { tenantId: string; installationId: string; estimateMicros: number;
  /** Told with each answer: the connector was switched off or lost its cap. The text of the refusal is the same. */
  onGone?: (gone: boolean) => void }): Promise<string | null> {
  const { tenantId, installationId } = a;
  // Adding nothing takes the row lock and returns the committed amount. No row = it throws = refused.
  const { spendUsd } = await tx.tenantConnectorSpend.update({
    where: { installationId, tenantId }, data: { spendUsd: { increment: 0 } }, select: { spendUsd: true },
  });
  const install = await tx.tenantConnector.findFirst({ where: { id: installationId, tenantId, isEnabled: true }, select: { spendCapUsd: true } });
  const now = install && connectorCallCeilingUsd(install, Number(spendUsd));
  a.onGone?.(now === null);
  if (now === null || now <= 0) return CAP_REACHED;
  if (Math.round(now * 1_000_000) !== a.estimateMicros) return "the amount left for this connector changed; the action was not run";
  const recent = { tenantId, resource: "run", createdAt: { gte: new Date(Date.now() - CONNECTOR_CALL_OPEN_MS) } };
  const started = await tx.activityLog.findMany({
    where: { ...recent, action: SPEND_ACTION.reserve, details: { path: ["installationId"], equals: installationId } }, select: { id: true },
  });
  if (started.length === 0) return null;
  const ended = await tx.activityLog.findMany({
    where: { ...recent, action: SPEND_ACTION.result, OR: started.map(s => ({ details: { path: ["spendId"], equals: s.id } })) }, select: { details: true },
  });
  const closed = new Set(ended.map(e => (e.details as { spendId?: unknown }).spendId));
  return started.every(s => closed.has(s.id)) ? null : "another paid call of this connector is still running; the action was not run";
}
