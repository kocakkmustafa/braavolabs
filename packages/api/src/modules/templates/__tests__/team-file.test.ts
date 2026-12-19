import { expect, it } from "vitest";
import { pilotScenarioSnapshot } from "../../template-pilot/pilot-scenario";
import { decodeTeamFile, encodeTeamFile } from "../team-file";

it("preserves the portable definition byte for byte without grants or private content", () => {
  const source = structuredClone(pilotScenarioSnapshot());
  source.agents[0].systemPrompt = "private instruction";
  const file = encodeTeamFile(source);
  expect(file).not.toContain("private instruction");
  const snapshot = decodeTeamFile(file);
  expect(snapshot.agents.every(a => a.tools.length === 0)).toBe(true);
  expect(encodeTeamFile(snapshot)).toBe(file);
});

it("rejects corrupt, oversized, ambiguous and unsupported files without echoing input", () => {
  const file = encodeTeamFile(pilotScenarioSnapshot());
  for (const bad of ["null", "{private", "ü".repeat(262145), file.slice(1),
    file.replace("team.v1", "team.v2"), file.replace('"schemaVersion":1', '"schemaVersion":2'),
    file.replace("{", '{"format":"other",'), file.replace("{", '{"enabled":true,'),
    file.replace("[redacted]", "private"), file.replace('"tools":[]', '"tools":["shell"]')]) {
    expect(() => decodeTeamFile(bad)).toThrow(/^Invalid team file$/);
  }
});
