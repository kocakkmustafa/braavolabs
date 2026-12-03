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

export interface PreviewNaturalLanguageEditInput {
  instruction: string;
  currentConfig: AgentConfig;
  tenantId: string;
  /** The acting user's role (JWT), as for every other agent tool write. */
  role: string;
}

const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export async function previewNaturalLanguageEdit(input: PreviewNaturalLanguageEditInput): Promise<NLEditResult> {
  const result = applyNaturalLanguageEdit({
    instruction: input.instruction,
    currentConfig: input.currentConfig,
    registeredTools: registeredNames(),
  });

  const previous = input.currentConfig.tools;
  const before = new Set(previous);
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
