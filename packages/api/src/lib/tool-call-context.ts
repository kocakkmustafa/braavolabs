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
  /** Set by the egress guard when a request of this call goes out (noteRequestLeft). */
  requestLeft?: boolean;
  /** Set right before a connector is asked to run the action. Until then nothing can have been charged. */
  connectorAsked?: boolean;
}

const storage = new AsyncLocalStorage<ToolCallContext>();

export function runWithToolCallContext<T>(ctx: ToolCallContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * SW-5: called where the egress rules let a request through, before it is sent. A handler with several requests can
 * have the second one refused before sending: then something did leave, and the call must not count as "never sent".
 */
export function noteRequestLeft(): void {
  const ctx = storage.getStore();
  if (ctx) ctx.requestLeft = true;
}

/** Called by the connector path as the last thing before the tool call goes to the outside service. */
export function noteConnectorAsked(): void {
  const ctx = storage.getStore();
  if (ctx) ctx.connectorAsked = true;
}

/** For a request that only prepares the action (a token refresh): it leaves, but the action itself has not. */
export function asPreparation<T>(fn: () => T): T {
  const ctx = storage.getStore();
  return ctx ? storage.run({ ...ctx }, fn) : fn();
}

export function getToolCallContext(): ToolCallContext | undefined {
  return storage.getStore();
}
