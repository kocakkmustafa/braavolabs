/** What a signed package cannot carry is refused at the export. The whole path: src/__tests__/db/signed-bundle.db.test.ts. */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pilotScenarioSnapshot } from "../../template-pilot/pilot-scenario";
import { toMicroAppBundle } from "../../templates/micro-app-manifest";
import { portableSnapshot } from "../../templates/portable-snapshot";
import { openBundle, signBundle } from "../signed-bundle";

beforeAll(() => {
  vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString());
});
afterAll(() => vi.unstubAllEnvs());

function sign(config?: object) {
  const source = structuredClone(pilotScenarioSnapshot());
  // Not what this test is about: a tool nobody can assign is refused too.
  for (const agent of source.agents) agent.tools = [];
  if (config) (source.pipelines[0].steps as { config?: object }[])[0].config = config;
  const snapshot = portableSnapshot(source);
  return signBundle(toMicroAppBundle(snapshot, { version: "1.0.0" }, { skillRequests: [], pluginRequests: [] }), snapshot);
}

it("AJS-09: a company with a milestone or an approval before a stage is not signed without it", () => {
  for (const config of [undefined, { approveBefore: false, milestone: false }]) {
    expect(openBundle(sign(config)).steps[0].length).toBeGreaterThan(0);
  }
  for (const gate of ["approveBefore", "milestone"]) {
    expect(() => sign({ [gate]: true })).toThrowError(expect.objectContaining({
      statusCode: 409, code: "bundle_not_portable", message: expect.stringContaining("milestone"),
    }));
  }
});
