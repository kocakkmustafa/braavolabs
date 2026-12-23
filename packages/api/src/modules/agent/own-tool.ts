import type { ToolDefinition } from "./registry";

// A request-scoped tool written in this repository (BIL-02 `computer_action`), as opposed to a
// connector's tool: it has no remote server, so the connector's run authority does not apply to
// it. Only this mark says so, never a name: a connector chooses its own names.
const own = new WeakSet<ToolDefinition>();

export function ownTool(tool: ToolDefinition): ToolDefinition {
  own.add(tool);
  return tool;
}
export const isOwnTool = (tool: ToolDefinition | undefined) => tool !== undefined && own.has(tool);
