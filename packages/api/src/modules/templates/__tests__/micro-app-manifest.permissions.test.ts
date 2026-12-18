import { describe, expect, it } from "vitest";
import { microAppBundleSchema, microAppManifestSchema, toMicroAppBundle, toMicroAppManifest,
  versionedMicroAppSchema } from "../micro-app-manifest";
import type { CompanyTemplateSnapshot } from "../templates.service";

const opts = { version: "1.0.0" };
const connector = { name: "list", connector: "demo", scopes: ["items:read"] };
const skill = { name: "summary", version: "1.0.0", permissions: ["items:read"] };
const requests = { skillRequests: [skill], pluginRequests: [] };
const snapshot: CompanyTemplateSnapshot = {
  name: "Example", description: null, primitives: [], pipelines: [], memorySeeds: [],
  agents: [{ handle: "source", name: "Reporter", role: "writer", model: "local", maxTokens: 256,
    systemPrompt: "private-prompt", tools: [connector] }],
};
const bundle = {
  schemaVersion: "2", name: "Example", description: null, version: "1.0.0", syntheticDataRef: null,
  agents: [{ handle: "agent-1", name: "Reporter", role: "writer", model: "local", maxTokens: 256,
    toolNames: ["list"] }],
  pipelines: [], connectorRequests: [{ provider: "demo", scopes: ["items:read"] }],
  skillRequests: [{ name: "summary", version: "1.0.0", permissions: ["items:read"] }], pluginRequests: [],
};

describe("EK3-06 declaration-only packages", () => {
  it("projects the CLI fixture without prompts, hidden grants or execution", () => {
    expect(toMicroAppBundle(snapshot, opts, requests)).toEqual(bundle);
    expect(versionedMicroAppSchema.parse(bundle)).toEqual(bundle);
    const withPlugin = { ...requests, pluginRequests: [{ ...skill, name: "formatter" }] };
    expect(toMicroAppBundle(snapshot, opts, withPlugin)).toMatchObject(withPlugin);
  });
  it("preserves strict legacy v1 without implying a permission decision", () => {
    const legacy = toMicroAppManifest(snapshot, opts);
    expect(versionedMicroAppSchema.parse(legacy)).toEqual(legacy);
    expect(legacy).not.toHaveProperty("skillRequests");
    expect(microAppManifestSchema.safeParse(bundle).success).toBe(false);
    expect(versionedMicroAppSchema.safeParse({ ...bundle, schemaVersion: "1" }).success).toBe(false);
    expect(versionedMicroAppSchema.safeParse({ ...legacy, schemaVersion: "2" }).success).toBe(false);
    expect(versionedMicroAppSchema.safeParse({ ...bundle, schemaVersion: "3" }).success).toBe(false);
  });
  it.each([
    { skillRequests: undefined }, { pluginRequests: undefined }, { connectorRequests: undefined },
    { granted: true }, { skillRequests: [{ ...skill, approved: true }] },
    { skillRequests: [{ ...skill, permissions: [] }] }, { skillRequests: [{ ...skill, permissions: ["*"] }] },
    { pluginRequests: [{ ...skill, permissions: ["read", "READ"] }] },
    { skillRequests: [{ ...skill, version: "latest" }] },
    { skillRequests: [{ ...skill, name: "api-key" }] },
    { skillRequests: [skill, { ...skill, name: "SUMMARY" }] },
    { connectorRequests: [{ provider: "demo", scopes: [] }] },
    { connectorRequests: [...bundle.connectorRequests, ...bundle.connectorRequests] },
    { agents: [{ ...bundle.agents[0], grant: true }] },
    { agents: [...bundle.agents, ...bundle.agents] },
  ])("rejects missing, ambiguous or unsafe declarations %#", patch => {
    expect(versionedMicroAppSchema.safeParse({ ...bundle, ...patch }).success).toBe(false);
  });
  it("rejects credential assignments across v2 display fields on both entry paths", () => {
    const secret = "token=private";
    for (const patch of [
      { name: secret }, { description: secret },
      ...["name", "role", "model"].map(key => ({ agents: [{ ...bundle.agents[0], [key]: secret }] })),
      { pipelines: [{ name: "P", trigger: "MANUAL", pipelineType: "SEQUENTIAL",
        maxDelegationDepth: 1, stepNames: [secret] }] },
    ]) expect(versionedMicroAppSchema.safeParse({ ...bundle, ...patch }).success).toBe(false);
    expect(() => toMicroAppBundle({ ...snapshot, description: secret }, opts, requests)).toThrow();
  });
  it("keeps hierarchical manager validation", () => {
    const pipeline = { name: "P", trigger: "MANUAL", pipelineType: "HIERARCHICAL",
      maxDelegationDepth: 1, stepNames: [], managerAgentHandle: "missing" };
    expect(microAppBundleSchema.safeParse({ ...bundle, pipelines: [pipeline] }).success).toBe(false);
  });
  it("never silently drops malformed or excess access requests", () => {
    const tools = (values: unknown[]) => ({ ...snapshot, agents: [{ ...snapshot.agents[0], tools: values }] });
    for (const values of [
      [{ ...connector, scopes: undefined }], [{ ...connector, token: "private" }],
      [{ ...connector, scopes: ["items:read", "bad scope"] }], Array(101).fill("search"),
      Array.from({ length: 51 }, (_, i) => ({ ...connector, connector: "demo" + i })),
      Array.from({ length: 51 }, (_, i) => ({ ...connector, scopes: ["read:" + i] })),
    ]) {
      expect(() => toMicroAppBundle(tools(values), opts, requests)).toThrow();
    }
  });
});
