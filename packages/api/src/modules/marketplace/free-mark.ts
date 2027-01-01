/**
 * An administrator marks an installed connector as free (FREE_CONNECTOR_MARK, default OFF). Nothing tells before its first bill that a
 * connector costs money, so under the provider spend cap one without a cap of its own runs only with this mark (closedWithoutMark in
 * connector-spend.ts). The mark is a person's word about one account: a new install, a changed tool list and the first reported cost end it.
 */
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { closedWithoutMark, freeMarkAsked, freeMarkEnabled } from "./connector-spend";
import { connectorSpentUsd, readConnectorSpend } from "./connector-spend-store";

/** `limited`: it has a cap of its own. `billed`: no cap (or 0, see closedWithoutMark), and a cost was reported or cannot be read; only a cap opens it. */
export type FreeMarkState = "limited" | "billed" | "free" | "unmarked";

function stateOf(install: { spendCapUsd: unknown; markedFree: boolean; costReported: boolean }, spentUsd: number): FreeMarkState {
  if (Number(install.spendCapUsd) > 0) return "limited";
  return spentUsd > 0 || install.costReported || install.spendCapUsd !== null ? "billed" : install.markedFree ? "free" : "unmarked";
}

function requireSwitch(): void {
  if (!freeMarkEnabled()) throw new AppError(404, "Not found");
}

export async function readFreeMarks(tenantId: string) {
  requireSwitch();
  const installs = await prisma.tenantConnector.findMany({
    where: { tenantId, isEnabled: true },
    select: { id: true, profile: true, accountRevision: true, spendCapUsd: true, markedFree: true, costReported: true, connector: { select: { name: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const spend = await readConnectorSpend(tenantId, installs.map(i => i.id));
  return {
    /** The spend cap is on: what is neither limited nor free is not used. */
    asked: freeMarkAsked(),
    connectors: installs.map(install => {
      const spentUsd = connectorSpentUsd(spend, install.id);
      return {
        id: install.id, name: install.connector.name, profile: install.profile, accountRevision: install.accountRevision,
        state: stateOf(install, spentUsd), limitUsd: install.spendCapUsd === null ? null : Number(install.spendCapUsd),
        closed: closedWithoutMark(install, spentUsd),
      };
    }),
  };
}

const change = z.strictObject({ markedFree: z.boolean(), accountRevision: z.string().min(1) });

export async function setFreeMark(actor: { tenantId: string; userId: string }, id: string, body: unknown): Promise<void> {
  requireSwitch();
  const { markedFree, accountRevision } = change.parse(body);
  const { tenantId, userId } = actor;
  await tenantTx(async tx => {
    const install = await tx.tenantConnector.findFirst({
      where: { id, tenantId, isEnabled: true }, select: { accountRevision: true, spendCapUsd: true, markedFree: true, costReported: true, profile: true, connector: { select: { slug: true } } },
    });
    if (!install) throw new AppError(404, "Connector not installed");
    const changed = () => new AppError(409, "This connector was changed; read it again", undefined, "CONNECTOR_CHANGED");
    // The word is about the account the administrator saw, not about one that was connected since.
    if (install.accountRevision !== accountRevision) throw changed();
    if (markedFree && (install.spendCapUsd !== null || install.costReported || connectorSpentUsd(await readConnectorSpend(tenantId, [id], tx), id) > 0)) {
      throw new AppError(409, "A connector with a spend cap or a reported cost cannot be marked as free", undefined, "CONNECTOR_COSTS_MONEY");
    }
    if (install.markedFree === markedFree) return;
    const { count } = await tx.tenantConnector.updateMany({
      where: { id, tenantId, accountRevision, isEnabled: true, ...(markedFree ? { spendCapUsd: null, costReported: false } : {}) }, data: { markedFree },
    });
    if (count === 0) throw changed();
    await tx.activityLog.create({ data: {
      tenantId, actor: userId, action: "marketplace.free_mark", resource: "tenant_connector", resourceId: id,
      details: { slug: install.connector.slug, profile: install.profile, markedFree },
    } });
  });
}

/**
 * An install without a cap reported a cost, whatever the amount: it is not free. A mark ends, and the note keeps it from being set again,
 * also where the total of the install rounds the amount away. Best effort, never thrown: an amount the total can hold closes the install too.
 */
export async function noteConnectorCost(tenantId: string, installId: string, connectorSlug: string, costUsd: number): Promise<void> {
  await tenantTx(async tx => {
    const where = { id: installId, tenantId };
    // The note first: it holds the row, and setFreeMark asks for a row without one. So a mark of the same moment is either refused or ended here.
    await tx.tenantConnector.updateMany({ where: { ...where, costReported: false }, data: { costReported: true } });
    const { count } = await tx.tenantConnector.updateMany({ where: { ...where, markedFree: true }, data: { markedFree: false } });
    if (count === 0) return;
    await tx.activityLog.create({ data: {
      tenantId, actor: "system", action: "marketplace.free_mark", resource: "tenant_connector", resourceId: installId,
      // null: something was reported that no amount can be read from.
      details: { slug: connectorSlug, markedFree: false, costUsd: costUsd > 0 ? costUsd : null },
    } });
  }).catch((err: unknown) => logger.error({ slug: connectorSlug, err: err instanceof Error ? err.name : "unknown" }, "The reported cost of a connector could not be noted"));
}
