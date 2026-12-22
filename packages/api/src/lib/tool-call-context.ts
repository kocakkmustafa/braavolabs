/**
 * Who is calling a tool handler (BRA-213).
 *
 * Tool handlers receive only their (tenant-scoped) input. A handler that starts
 * long-lived background work (web_research_deep) needs to know which run/step
 * started it so the work can be tied to that run — in particular so it stops
 * when the run is cancelled. executeTool wraps the handler call in this context;
 * the handler reads it. Absent (undefined) for ad-hoc/direct handler calls.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface ToolCallContext {
  runId?: string;
  runStepId?: string;
  tenantId: string;
  companyId: string;
  /** What the executor reserved for this very call (paid tools only, ENT-06 e). */
  reservedMicros?: number;
}

const storage = new AsyncLocalStorage<ToolCallContext>();

export function runWithToolCallContext<T>(ctx: ToolCallContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function getToolCallContext(): ToolCallContext | undefined {
  return storage.getStore();
}
