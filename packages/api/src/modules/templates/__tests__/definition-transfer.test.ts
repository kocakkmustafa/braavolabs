import { describe, expect, it } from "vitest";
import { definitionDraft, readDefinitions, shareDefinitions } from "../definition-transfer";

const privateAgent = {
  id: "private-id", name: "private-name", role: "content_writer", systemPrompt: "private-prose",
  model: "private-model", tools: ["mcp_private_endpoint", "recall_memory", { name: "create_draft", token: "private" }],
  memory: ["private"], config: { key: "private" }, autoApprove: true,
};
describe("definition files", () => {
  it("round trips public structure without exporting source labels, prompts, grants or tool arguments", () => {
    const exported = shareDefinitions([privateAgent, { ...privateAgent, role: "private" }]);
    expect(JSON.stringify(exported)).not.toContain("private");
    expect(readDefinitions(exported)).toEqual([
      { name: "Agent-1", role: "content_writer", tools: ["create_draft", "recall_memory"], setupRequired: true },
      { name: "Agent-2", role: "role-2", tools: ["create_draft", "recall_memory"], setupRequired: true },
    ]);
    expect(readDefinitions(exported.skills)).toEqual(readDefinitions(exported));
  });
  it("rebuilds individual and legacy definitions and discards file and command content", () => {
    const item = { ...privateAgent, fileName: "../private", content: "private", enabled: true, signature: "private" };
    const projected = readDefinitions(item);
    expect(readDefinitions({ skills: [item], settings: { command: "private" }, hooks: ["private"] })).toEqual(projected);
    expect(JSON.stringify(projected)).not.toMatch(/private|enabled|signature/);
  });
  it.each([null, "private", {}, { skills: [] }, { skills: "private" }, { tools: "private" }, { skills: [privateAgent, null] }])(
    "rejects a malformed input without leaking its fields", raw => {
      expect(() => readDefinitions(raw)).toThrow("Invalid definition package");
    },
  );
});

it.each(["openclaw", "nemoclaw", "claude-code-routine", "claude-automation"])("round trips %s into a draft", source => {
  const shared = shareDefinitions([privateAgent, { ...privateAgent, role: "private" }]);
  const payload = source.startsWith("claude") ? shared.claudeMd + "\n\nprivate" : JSON.stringify({ ...shared, hooks: ["private"] });
  const result = definitionDraft(source, payload);
  expect(result).toEqual({ name: "Imported definitions", trigger: "MANUAL", steps: [], enabled: false,
    config: { importedFrom: source, setupRequired: true, definitions: readDefinitions(shared) } });
  expect(JSON.stringify(result)).not.toContain("private");
});
it("never includes invalid JSON in exceptions", () => {
  expect(() => definitionDraft("openclaw", "private")).toThrow("Invalid definition package");
  expect(definitionDraft("n8n", "private")).toBeNull();
});
it("never creates a phantom agent from an empty export", () => {
  const empty = shareDefinitions([]);
  expect(() => definitionDraft("openclaw", JSON.stringify(empty))).toThrow();
  expect(() => definitionDraft("claude-automation", empty.claudeMd)).toThrow();
});
it("retains only public structural labels from a legacy skill file", () => {
  const content = "## Role\ncontent_writer\n\n## System Prompt\nprivate\n\n## Available Tools\n- `create_draft`\n- `mcp_private`\n";
  expect(readDefinitions([{ content }])).toEqual(readDefinitions(privateAgent).map(d => ({ ...d, tools: ["create_draft"] })));
  expect(definitionDraft("claude-code-routine", content)?.config.definitions).toEqual(readDefinitions([{ content }]));
});

it("drops the legacy bundle orchestrator without creating a phantom agent", () => {
  const master = { fileName: "orchestrator.md", description: "Master orchestrator for private", content: "private" };
  const legacy = { skills: [{ fileName: "writer.md", name: "private", content: "## Role\ncontent_writer" }, master] };
  expect(readDefinitions(legacy)).toHaveLength(1);
  expect(readDefinitions(legacy)[0].role).toBe("content_writer");
  expect(() => readDefinitions({ skills: [master] })).toThrow("Invalid definition package");
});
it.each(["generic", "n8n", "mcp"])("keeps skill files inert under the %s adapter", source => {
  const bundle = { skills: [privateAgent], settings: { command: "private" }, nodes: [{ type: "http" }] };
  const draft = definitionDraft(source, JSON.stringify(bundle));
  expect(draft).toMatchObject({ enabled: false, steps: [], config: { definitions: [{ role: "content_writer" }] } });
  expect(JSON.stringify(draft)).not.toContain("private");
  expect(definitionDraft(source, JSON.stringify({ nodes: bundle.nodes }))).toBeNull();
});

it("does not pass raw agent definitions or prompt manifests on to graph conversion", () => {
  for (const data of [privateAgent, [privateAgent], { agents: [privateAgent] }, { prompts: { system: "private" } }]) {
    const result = definitionDraft("generic", JSON.stringify(data));
    expect(result).toMatchObject({ enabled: false, steps: [] });
    expect(JSON.stringify(result)).not.toContain("private");
  }
});
it("leaves the MCP prompt inventory with its own adapter", () => {
  expect(definitionDraft("mcp", JSON.stringify({ name: "server", prompts: [{ name: "demo" }], tools: [] }))).toBeNull();
});
it.each(["claude-code-routine", "claude-automation"])("recognizes structured files behind a %s label", source => {
  const bundle = shareDefinitions([privateAgent, privateAgent]);
  expect(definitionDraft(source, JSON.stringify(bundle))?.config.definitions).toEqual(readDefinitions(bundle));
});
