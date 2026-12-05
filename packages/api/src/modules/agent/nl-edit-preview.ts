/**
 * BRA-261: the NL-edit PREVIEW. The rule-based editor only ever names registered tools; this wrapper then applies the
 * same role / plan policy that "apply" will enforce (tool-policy), so a tool the user cannot assign is dropped HERE and
 * reported (droppedTools) instead of failing the whole apply later with a 403. The prompt / model / name / ... changes
 * of the same instruction are kept: one unavailable tool never rejects the rest of the edit.
 *
 * "Apply" itself is unchanged and still guarded (guardAgentTools in updateAgentWithHistory): a client that sends a
 * tool the policy refuses still gets 400 / 403.
 */
import { applyNaturalLanguageEdit, summarizeEdit, type AgentConfig, type ConfigChange, type NLEditResult } from "./nl-editor";
import { filterAgentTools, registeredNames } from "./tool-policy";
import { logger } from "../../lib/logger";

export interface PreviewNaturalLanguageEditInput {
  instruction: string;
  currentConfig: AgentConfig;
  tenantId: string;
  /** The acting user's role (JWT), as for every other agent tool write. */
  role: string;
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * The tenant's enabled connector (mcp_) tools by LOWER-CASE name -> real name. The editor lower-cases what the user typed,
 * connector names are case-sensitive, so the real name is put back after the edit. Read only when the instruction names
 * an `mcp_` tool; an unreadable list = no connector tools (fail-closed, the same as the policy).
 */
async function connectorToolsByLowerName(tenantId: string, instruction: string): Promise<Map<string, string>> {
  const byLower = new Map<string, string>();
  if (!/\bmcp_/i.test(instruction)) return byLower;
  try {
    const { listConnectorToolsForTenant } = await import("../marketplace/dynamic-tools");
    for (const t of await listConnectorToolsForTenant(tenantId)) byLower.set(t.name.toLowerCase(), t.name);
  } catch (err) {
    // treated as "this tenant has no connector tools" (fail-closed), but no longer silently (PR-1b(b), #372 low)
    logger.warn({ tenantId, err }, "NL-edit preview: connector tool list unreadable - treating it as no connector tools");
  }
  return byLower;
}

export async function previewNaturalLanguageEdit(input: PreviewNaturalLanguageEditInput): Promise<NLEditResult> {
  const previous = input.currentConfig.tools;
  const before = new Set(previous);
  const registered = registeredNames();
  const connectors = await connectorToolsByLowerName(input.tenantId, input.instruction);
  const edited = applyNaturalLanguageEdit({
    instruction: input.instruction,
    currentConfig: input.currentConfig,
    registeredTools: new Set([...registered, ...connectors.keys()]),
  });
  // a connector tool the editor added under its lower-case spelling goes back to its real name
  const realName = (t: string) => (!before.has(t) && !registered.has(t) && connectors.has(t) ? connectors.get(t)! : t);
  // ... and when the agent already holds that tool under its real name, the editor's lower-case add would show it twice
  const realNames = (list: string[]) => [...new Set(list.map(realName))];
  const result: NLEditResult = {
    ...edited,
    updatedConfig: { ...edited.updatedConfig, tools: realNames(edited.updatedConfig.tools) },
    changes: edited.changes.map((c) => (c.field === "tools" && Array.isArray(c.newValue) ? { ...c, newValue: realNames(c.newValue as string[]) } : c)),
  };

  if (!result.updatedConfig.tools.some((t) => !before.has(t))) return result; // nothing new to check

  const { dropped } = await filterAgentTools({
    tenantId: input.tenantId,
    role: input.role,
    requested: result.updatedConfig.tools,
    previous,
    where: "company.agent.nl-edit.preview",
  });
  if (dropped.length === 0) return result;

  const drop = new Set(dropped);
  const changes: ConfigChange[] = [];
  for (const change of result.changes) {
    if (change.field !== "tools" || !Array.isArray(change.newValue)) {
      changes.push(change);
      continue;
    }
    const newValue = (change.newValue as string[]).filter((t) => !drop.has(t));
    if (sameList(newValue, change.oldValue as string[])) continue; // this change was only the dropped tool(s)
    changes.push({ ...change, newValue });
  }
  const droppedTools = [...new Set([...result.droppedTools, ...dropped])];
  return {
    updatedConfig: { ...result.updatedConfig, tools: result.updatedConfig.tools.filter((t) => !drop.has(t)) },
    changes,
    droppedTools,
    summary: summarizeEdit(changes, droppedTools, input.instruction.trim()),
  };
}
