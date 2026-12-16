import { CONNECTOR_TOOL_NAME_PATTERN, MAX_TOOLS_PER_AGENT, TOOL_NAME_PATTERN } from "../agent/tool-policy-config";

/** Agent.tools is JSON. Match the write-side shape without inventing a role or granting tools. */
export function storedToolNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_TOOLS_PER_AGENT) return null;
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name === "string" && (TOOL_NAME_PATTERN.test(name) || CONNECTOR_TOOL_NAME_PATTERN.test(name))) {
      names.add(name);
    }
  }
  return [...names];
}

export function requireToolNames(names: string[] | null): string[] {
  if (!names) throw new Error("Invalid stored agent tool list");
  return names;
}
