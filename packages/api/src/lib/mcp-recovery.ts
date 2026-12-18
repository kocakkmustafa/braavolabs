// The tool executor preserves only error text. Match complete platform-owned
// messages so no provider text enters approval recovery instructions.
const next = "The action may have run. Do not repeat it automatically. Check the external service's activity first. Only if nothing happened, reconnect and request fresh approval.";
export const interrupted = "MCP connection interrupted. " + next;
export const missingSession = "MCP returned 404. Check the connector URL and session. " + next;

export function isMcpRecovery(message: unknown): message is string {
  return message === interrupted || message === missingSession;
}
