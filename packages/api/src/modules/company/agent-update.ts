import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { guardAgentTools } from "../agent/tool-policy";
import { followOwnChange } from "../pipeline/schedule-session";
import type { ReasoningEffort } from "../../services/reasoning-effort";
import { assertAgentReader, keepReader, loadReaderScope, secondReadEnabled } from "../pipeline/second-read-choice";
import { assertModelChange, loadModelAuthority, modelAuthorityEnabled, touchesModel } from "./model-authority";

type AgentChanges = Pick<Prisma.AgentUpdateInput,
  "name" | "role" | "systemPrompt" | "model" | "maxTokens" | "tools" | "autonomy" | "modelMode" | "modelModeConfig"> & { reasoningEffort?: ReasoningEffort | null };

/** The snapshot, mutation and audit commit together on the RLS-bound connection. */
export async function updateAgentWithHistory(input: {
  tenantId: string;
  companyId: string;
  agentId: string;
  actor: string;
  data: AgentChanges;
  kind: "update" | "nl-edit";
  updatedFields?: string[];
  /**
   * BRA-217: REQUIRED, so no caller can write a tool list without saying who is acting. When `data.tools` is set,
   * the DELTA against the locked row's current tools is validated (role + plan + registry) before anything is
   * written; names already on the agent pass unchanged.
   */
  toolActor: { role: string };
  /** MAL-08: the model and level the person saw. Another stored one answers 409 and nothing is written. */
  expected?: { model?: string; reasoningEffort?: ReasoningEffort | null };
}) {
  // Loaded before the transaction, so no second connection is needed while the row is locked. A failure here is met again below.
  const authority = touchesModel(input.data)
    ? await loadModelAuthority({ tenantId: input.tenantId, companyId: input.companyId, role: input.toolActor.role }).catch(() => undefined)
    : undefined;
  const readers = secondReadEnabled() && (input.data.model !== undefined || input.data.modelModeConfig !== undefined)
    ? await loadReaderScope({ tenantId: input.tenantId, companyId: input.companyId, role: input.toolActor.role }).catch(() => undefined) : undefined;
  return tenantTx(async (tx) => {
    const company = await tx.company.findFirst({
      where: { id: input.companyId, tenantId: input.tenantId },
    });
    if (!company) throw new AppError(404, "Company not found");

    // Serialize edits before reading the snapshot or assigning its version.
    // The explicit tenant join also protects the raw query when RLS is bypassed.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT a.id FROM agents a JOIN companies c ON c.id = a.company_id
      WHERE a.id = ${input.agentId} AND c.id = ${input.companyId}
        AND c.tenant_id = ${input.tenantId}
      FOR UPDATE OF a
    `;
    if (locked.length === 0) throw new AppError(404, "Agent not found");
    const agent = await tx.agent.findFirst({
      where: { id: input.agentId, companyId: company.id, company: { tenantId: input.tenantId } },
    });
    if (!agent) throw new AppError(404, "Agent not found");
    const { expected } = input;
    if (expected && ((expected.model !== undefined && expected.model !== agent.model)
      || (expected.reasoningEffort !== undefined && expected.reasoningEffort !== agent.reasoningEffort))) {
      throw new AppError(409, "The agent changed since it was read", undefined, "AGENT_CHANGED");
    }
    // BRA-217: validate BEFORE the first write (version row, update, audit) so a refusal leaves no trace.
    let data = input.data;
    if (input.data.tools !== undefined) {
      const accepted = await guardAgentTools({
        tenantId: input.tenantId,
        role: input.toolActor.role,
        requested: input.data.tools,
        previous: Array.isArray(agent.tools) ? agent.tools.filter((t): t is string => typeof t === "string") : [],
        where: input.kind === "nl-edit" ? "agent.nl-edit" : "agent.update",
      });
      data = { ...input.data, tools: accepted as any };
    }
    // KOD-10: the second model that reads its results is never the one that writes them.
    if (data.modelModeConfig !== undefined) data = { ...data, modelModeConfig: keepReader(data.modelModeConfig, agent.modelModeConfig) };
    assertAgentReader({ model: data.model ?? agent.model, modelModeConfig: data.modelModeConfig === undefined ? agent.modelModeConfig : data.modelModeConfig }, agent, readers);
    // MAL-08: a new model on the agent needs the role, the route, the policy and room in the company limit.
    await assertModelChange({
      tenantId: input.tenantId, companyId: company.id, role: input.toolActor.role,
      before: agent, after: {
        model: input.data.model, modelMode: input.data.modelMode, modelModeConfig: input.data.modelModeConfig,
        reasoningEffort: input.data.reasoningEffort,
      },
      authority,
    });
    const latest = await tx.agentVersion.findFirst({
      where: { agentId: agent.id, agent: { company: { tenantId: input.tenantId } } }, orderBy: { version: "desc" },
    });
    const version = (latest?.version ?? 0) + 1;
    await tx.agentVersion.create({
      data: {
        agentId: agent.id,
        version,
        label: input.kind === "nl-edit" ? `NL edit v${version}` : null,
        snapshot: {
          name: agent.name, role: agent.role, systemPrompt: agent.systemPrompt,
          model: agent.model, maxTokens: agent.maxTokens, tools: agent.tools,
          autonomy: agent.autonomy,
          modelMode: agent.modelMode, modelModeConfig: agent.modelModeConfig,
          ...(modelAuthorityEnabled() ? { reasoningEffort: agent.reasoningEffort } : {}),
        },
        changeSummary: input.kind === "nl-edit"
          ? `Applied NL edit: name=${input.data.name}, role=${input.data.role}, model=${input.data.model}`
          : "Auto-snapshot before update",
        createdBy: input.actor,
      },
    });
    const updated = await tx.agent.update({ where: { id: agent.id, company: { tenantId: input.tenantId } }, data });
    await followOwnChange(tx, { tenantId: input.tenantId, userId: input.actor }, agent);
    const changed = modelAuthorityEnabled() ? {
      ...(updated.model !== agent.model ? { model: { from: agent.model, to: updated.model } } : {}),
      ...(updated.reasoningEffort !== agent.reasoningEffort
        ? { reasoningEffort: { from: agent.reasoningEffort, to: updated.reasoningEffort } } : {}),
      ...(updated.modelMode !== agent.modelMode ? { modelMode: { from: agent.modelMode, to: updated.modelMode } } : {}),
      ...(!isDeepStrictEqual(updated.modelModeConfig, agent.modelModeConfig)
        ? { modelModeConfig: { from: agent.modelModeConfig, to: updated.modelModeConfig } } : {}),
    } : {};
    const modelChange = Object.keys(changed).length > 0 ? changed : undefined;
    const details = input.kind === "nl-edit"
      ? { version, updatedFields: input.updatedFields ?? [], ...modelChange } : modelChange;
    await tx.activityLog.create({
      data: {
        tenantId: input.tenantId, actor: input.actor,
        action: input.kind === "nl-edit" ? "agent.nl-edit.apply" : "agent.update",
        resource: "agent", resourceId: agent.id,
        ...(details ? { details } : {}),
      },
    });
    return { agent: updated, version };
  });
}
