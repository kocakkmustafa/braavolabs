import { TARGET_LIST_TOOL, targetListEnabled } from "../external/agent-targets";
import { CONNECTOR_TOOL_NAME_PATTERN, MAX_TOOLS_PER_AGENT, TOOL_NAME_PATTERN } from "../agent/tool-policy-config";

/**
 * OTO-03: `external_control` takes ids, so an agent that holds it also gets the list they come from (switch
 * EXTERNAL_TARGET_LIST). Nobody gives that list to an agent by name; a stored name alone gives nothing.
 */
function withCompanions(names: Set<string>) {
  names.delete(TARGET_LIST_TOOL);
  return names.has("external_control") && targetListEnabled() ? [...names, TARGET_LIST_TOOL] : [...names];
}

/** Agent.tools is JSON. Match the write-side shape without inventing a role or granting tools. */
export function storedToolNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_TOOLS_PER_AGENT) return null;
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name === "string" && (TOOL_NAME_PATTERN.test(name) || CONNECTOR_TOOL_NAME_PATTERN.test(name))) {
      names.add(name);
    }
  }
  return withCompanions(names);
}

export function requireToolNames(names: string[] | null): string[] {
  if (!names) throw new Error("Invalid stored agent tool list");
  return names;
}
