/** The screen-side copy of the shared work contract equals the golden vectors of @braavo/core. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as work from "../types/work";

const read = (rel: string) => readFileSync(join(__dirname, "../../..", rel), "utf8");
const vectors = JSON.parse(read("braavo-core/vectors/relay-contract.json")).work;
const source = read("core/src/types/work.ts");

/** Field name -> may be null, read from the interface text (types are gone at run time). */
function fields(name: string): Record<string, boolean> {
  const body = new RegExp(`export interface ${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(source)![1];
  return Object.fromEntries([...body.matchAll(/^ {2}(\w+): (\{|[^\n]*;)/gm)].map(m => [m[1], m[2].endsWith("| null;")]));
}

describe("work contract parity", () => {
  it("every list of values", () => {
    const c = vectors.constants;
    expect({
      limitKinds: work.LIMIT_KINDS, limitScopes: work.LIMIT_SCOPES, sessionKinds: work.SESSION_RECORD_KINDS, sessionStates: work.SESSION_RECORD_STATES,
      connectionKinds: work.CONNECTION_KINDS, connectionStates: work.CONNECTION_STATES, connectionKeyPlaces: work.CONNECTION_KEY_PLACES,
      connectionBilling: work.CONNECTION_BILLING, computerStates: work.COMPUTER_STATES, computerSurfaces: work.COMPUTER_SURFACES,
      agentStatuses: work.AGENT_RECORD_STATUSES, agentEfforts: work.AGENT_RECORD_EFFORTS,
    }).toEqual({
      limitKinds: c.limitKinds, limitScopes: c.limitScopes, sessionKinds: c.sessionKinds, sessionStates: c.sessionStates,
      connectionKinds: c.connectionKinds, connectionStates: c.connectionStates, connectionKeyPlaces: c.connectionKeyPlaces,
      connectionBilling: c.connectionBilling, computerStates: c.computerStates, computerSurfaces: c.computerSurfaces,
      agentStatuses: c.agentStatuses, agentEfforts: c.agentEfforts,
    });
  });

  it("no list is written inside an interface, where the test above cannot see it", () => {
    const literals = [...source.matchAll(/^ {2,}\w+: .*"[^"\n]+".*;$/gm)].map(m => m[0].trim());
    expect(literals).toEqual(['reason: "limit-reached";']);
  });

  it.each([
    ["WorkStop", vectors.stops], ["ProjectRecord", vectors.records.project], ["SessionRecord", vectors.records.session],
    ["AgentRecord", vectors.records.agent], ["ConnectionRecord", vectors.records.connection], ["ComputerRecord", vectors.records.computer],
  ])("%s has the fields of the contract, null where the contract allows it", (name, cases) => {
    const accepted = (cases as { expect: string; output: Record<string, unknown> }[]).filter(c => c.expect === "valid").map(c => c.output);
    const want = Object.fromEntries(Object.keys(accepted[0]).map(key => [key, accepted.some(row => row[key] === null)]));
    expect(fields(name)).toEqual(want);
  });
});
