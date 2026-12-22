/**
 * ENT-06 d (BRA-489): the running cost of a connector install, in `tenant_connector_spend`. This file is the only reader and writer.
 *
 * Every reader uses the new table. The writer moves behind CONNECTOR_SPEND_TABLE (default OFF): off, it raises the old column
 * `tenant_connectors.spend_usd` and a database trigger carries the difference over; on, it raises the new table only. Never both:
 * the trigger would count the amount twice. The rollout and the way back are in connector-spend.md.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";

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
