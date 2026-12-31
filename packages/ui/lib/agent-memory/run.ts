/** What the question about remembering needs from the answer of GET /runs/:id. */
const TOOLS = new Set(["store_memory", "generate_brand_voice", "generate_icp"]);
/** api: modules/memory/capture.ts */
const REFUSAL = "Memory capture requires current consent";
const rows = (value: unknown) => (Array.isArray(value) ? value : []).filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
const text = (value: unknown) => typeof value === "string" ? value : "";

/** `mark` is another one whenever a tool call has begun or ended; `refused`: an agent wanted to keep something and had no yes. */
export function runMemoryState(run: unknown) {
  const from = rows([run])[0] ?? {};
  const calls = rows(from.steps).flatMap(step => rows(step.toolCalls)).filter(call => TOOLS.has(text(call.toolName)));
  return {
    companyId: text(from.companyId), runId: text(from.id), status: text(from.status),
    mark: [from.status, ...calls.map(call => `${text(call.id)}:${text(call.status)}`)].join(),
    refused: calls.some(call => call.status !== "COMPLETED" && text(call.error).includes(REFUSAL)),
  };
}
