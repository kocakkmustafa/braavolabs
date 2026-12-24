import { prisma } from "../../lib/db";
import type { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { logger } from "../../lib/logger";
import { guardRestoredAgentTools } from "./tool-policy";
import { assertModelChange, loadModelAuthority, modelAuthorityEnabled, type ModelAuthorityView } from "../company/model-authority";
import type { AgentDiff } from "@ai-company-os/core";

/** Serialize every authenticated history writer on the same tenant-owned agent. */
export async function lockAgentHistory(tx: Prisma.TransactionClient, agentId: string, tenantId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT a.id FROM agents a JOIN companies c ON c.id = a.company_id
    WHERE a.id = ${agentId} AND c.tenant_id = ${tenantId} FOR UPDATE OF a
  `;
  if (rows.length === 0) throw new AppError(404, "Agent not found");
}

/**
 * Take a snapshot of the current agent config and store it as a new version.
 * Version numbers auto-increment per agent.
 */
export async function createVersion(
  agentId: string,
  opts?: { label?: string; changeSummary?: string; createdBy?: string },
  tx?: Prisma.TransactionClient,
) {
  const db = tx ?? prisma;
  const agent = await db.agent.findUnique({ where: { id: agentId } });
  if (!agent) throw new Error(`Agent ${agentId} not found`);

  // Determine next version number
  const latest = await db.agentVersion.findFirst({
    where: { agentId },
    orderBy: { version: "desc" },
  });
  const nextVersion = (latest?.version ?? 0) + 1;

  // Build snapshot from current agent state
  const snapshot: Record<string, any> = {
    name: agent.name,
    role: agent.role,
    systemPrompt: agent.systemPrompt,
    tools: agent.tools,
    model: agent.model,
    maxTokens: agent.maxTokens,
    autonomy: agent.autonomy,
    ...(modelAuthorityEnabled() ? { reasoningEffort: agent.reasoningEffort } : {}),
  };

  const version = await db.agentVersion.create({
    data: {
      agentId,
      version: nextVersion,
      label: opts?.label ?? null,
      snapshot,
      changeSummary: opts?.changeSummary ?? null,
      createdBy: opts?.createdBy ?? null,
    },
  });

  if (!tx) logger.info({ agentId, version: nextVersion }, "Agent version created");
  return version;
}

/**
 * List all versions for an agent, ordered newest-first.
 */
export async function listVersions(agentId: string) {
  return prisma.agentVersion.findMany({
    where: { agentId },
    orderBy: { version: "desc" },
    select: {
      id: true,
      version: true,
      label: true,
      changeSummary: true,
      createdBy: true,
      createdAt: true,
    },
  });
}

/**
 * Get a specific version's full detail including snapshot.
 */
export async function getVersion(agentId: string, version: number, tx?: Prisma.TransactionClient) {
  return (tx ?? prisma).agentVersion.findUnique({
    where: { agentId_version: { agentId, version } },
  });
}

/**
 * Compare two versions of an agent and return field-level diffs.
 */
export async function diffVersions(
  agentId: string,
  v1: number,
  v2: number,
): Promise<AgentDiff[]> {
  const [ver1, ver2] = await Promise.all([
    getVersion(agentId, v1),
    getVersion(agentId, v2),
  ]);

  if (!ver1) throw new Error(`Version ${v1} not found for agent ${agentId}`);
  if (!ver2) throw new Error(`Version ${v2} not found for agent ${agentId}`);

  const snap1 = ver1.snapshot as Record<string, any>;
  const snap2 = ver2.snapshot as Record<string, any>;

  const allKeys = new Set([...Object.keys(snap1), ...Object.keys(snap2)]);
  const diffs: AgentDiff[] = [];

  for (const key of allKeys) {
    const old = snap1[key];
    const cur = snap2[key];
    // An older snapshot without the key and a newer one with null say the same: not set.
    if (JSON.stringify(old) !== JSON.stringify(cur) && (key !== "reasoningEffort" || (old ?? null) !== (cur ?? null))) {
      diffs.push({ field: key, oldValue: old ?? null, newValue: cur ?? null });
    }
  }

  return diffs;
}

/**
 * Rollback an agent to a previous version.
 * This restores the agent fields from the target version's snapshot
 * and creates a new version documenting the rollback.
 */
export async function rollbackToVersion(
  agentId: string,
  targetVersion: number,
  userId: string | undefined,
  tx: Prisma.TransactionClient | undefined,
  /**
   * BRA-217: REQUIRED. A rollback restores OLD state, so it is a side door around the agent write routes: the
   * snapshot may hold a paid or elevated tool the actor could not add today. Every name in the snapshot is
   * validated as NEWLY ADDED (`previous = []`), never as "already on the agent".
   */
  toolActor: { tenantId: string; role: string },
  /** MAL-08: loaded before the transaction, so the check needs no second connection while the row is locked. */
  authority?: ModelAuthorityView,
) {
  const db = tx ?? prisma;
  const target = await getVersion(agentId, targetVersion, tx);
  if (!target) throw new Error(`Version ${targetVersion} not found for agent ${agentId}`);

  const snap = target.snapshot as Record<string, any>;
  // Old snapshots without a `tools` key leave the agent's tools untouched (Prisma ignores undefined).
  // BRA-271: an unregistered / malformed name (a tool retired since the version was saved) is dropped and reported in
  // `droppedTools`; a role / plan refusal is still an error and writes nothing.
  const restored = snap.tools === undefined
    ? undefined
    : await guardRestoredAgentTools({
      tenantId: toolActor.tenantId, role: toolActor.role, requested: snap.tools, previous: [], where: "agent.rollback",
    });
  const restoredTools = restored?.accepted;
  const droppedTools = restored?.dropped ?? [];
  let previous: { model: string; reasoningEffort: string | null } | undefined;
  let reasoningEffort = snap.reasoningEffort as string | null | undefined;
  let droppedEffort: string | undefined;

  // MAL-08: a rollback may bring back a model the actor could not choose today; it is judged like a new choice.
  if (modelAuthorityEnabled()) {
    const current = await db.agent.findFirst({
      where: { id: agentId, company: { tenantId: toolActor.tenantId } },
      select: { companyId: true, model: true, modelModeConfig: true, reasoningEffort: true },
    });
    if (!current) throw new AppError(404, "Agent not found");
    previous = current;
    const actor = { tenantId: toolActor.tenantId, companyId: current.companyId, role: toolActor.role };
    // A level the model does not have (any more) is left out and reported, like a retired tool; the version stays usable.
    if (reasoningEffort != null && reasoningEffort !== current.reasoningEffort) {
      authority ??= await loadModelAuthority(actor);
      if (!authority.efforts(snap.model ?? current.model).some(level => level === reasoningEffort)) {
        droppedEffort = reasoningEffort;
        reasoningEffort = null;
      }
    }
    await assertModelChange({ ...actor, before: current, after: { model: snap.model, reasoningEffort }, authority });
  }

  // Update agent to the target snapshot's values
  const updated = await db.agent.update({
    where: { id: agentId },
    data: {
      name: snap.name,
      role: snap.role,
      systemPrompt: snap.systemPrompt,
      tools: restoredTools,
      model: snap.model,
      maxTokens: snap.maxTokens,
      // Old snapshots predate this field; preserve autonomy when absent.
      autonomy: snap.autonomy,
      ...(modelAuthorityEnabled() ? { reasoningEffort } : {}),
    },
  });

  // Create a new version documenting the rollback
  const rollbackVersion = await createVersion(agentId, {
    label: `Rollback to v${targetVersion}`,
    changeSummary: `Rolled back to version ${targetVersion}`,
    createdBy: userId,
  }, tx);

  if (!tx) logger.info(
    { agentId, targetVersion, newVersion: rollbackVersion.version },
    "Agent rolled back",
  );

  /** For the audit entry; empty while the switch is off. */
  const modelChange = {
    ...(previous && previous.model !== updated.model ? { model: { from: previous.model, to: updated.model } } : {}),
    ...(previous && previous.reasoningEffort !== updated.reasoningEffort
      ? { reasoningEffort: { from: previous.reasoningEffort, to: updated.reasoningEffort } } : {}),
    ...(droppedEffort !== undefined ? { droppedEffort } : {}),
  };
  return { agent: updated, version: rollbackVersion, droppedTools, droppedEffort, modelChange };
}
