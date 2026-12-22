import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withTeamActor } from "../../../services/team-model-policy";
import { runAgentLoop } from "../claude";

const m = vi.hoisted(() => ({ member: vi.fn(), rows: vi.fn(), send: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "api", OFFLINE_MODE: false } }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: {
  companyMember: { findFirst: m.member }, userAIConfig: { findMany: m.rows },
} }));
vi.mock("../../../lib/ssrf", () => ({ safeExternalFetch: m.send, SsrfError: class extends Error {} }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../tool-executor", () => ({ executeTool: vi.fn() }));
vi.mock("../registry", () => ({ getTool: vi.fn() }));
vi.mock("../claude-local", () => ({ runLocalAgentLoop: vi.fn() }));

const actor = { tenantId: "team-tenant", userId: "u", role: "ADMIN" };
const primary = { provider: "CEREBRAS" as const, model: "gpt-oss-120b" };
const backup = { provider: "OPENAI", model: "gpt-4o" };
const input = { tenantId: actor.tenantId, systemPrompt: "policy", userMessage: "test", toolNames: [] };
function configure(allowed: object[], maxEffort?: string) {
  vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: actor.tenantId, companyId: "team", allowed, maxEffort }]));
}
function run(options = {}) {
  return withTeamActor(actor, "team", () => runAgentLoop({ ...input, ...options }));
}
beforeEach(() => {
  vi.resetAllMocks();
  m.member.mockResolvedValue({ user: { role: "ADMIN" } });
  m.rows.mockResolvedValue([primary, backup].map((p,i) => ({
    ...p, tenantId: actor.tenantId, id: String(i), encryptedApiKey: "synthetic", isDefault: !i, fallbackOrder: i || null,
  })));
  m.send.mockImplementation(async () => Response.json({ choices: [{message: {content:"done"}, finish_reason:"stop"}] }));
  configure([primary], "medium");
});
afterEach(() => vi.unstubAllEnvs());

it.each([["high","medium"],["low","low"],[undefined,"medium"]])("bounds %s in the serialized body", async (reasoningEffort, expected) => {
  await run({ aiConfigOverride: { ...primary, apiKey: "synthetic" }, reasoningEffort });
  expect(JSON.parse(m.send.mock.calls[0][1].body)).toMatchObject({ model: primary.model, reasoning_effort: expected });
});
it.each([null, {user:{role:"MEMBER"}}])("rechecks membership during transport retry", async member => {
  m.send.mockImplementationOnce(() => {
    m.member.mockResolvedValue(member);
    return new Response("", {status: 429, headers: {"retry-after":"0.01"}});
  });
  await expect(run()).rejects.toThrow("Team model");
  expect(m.send).toHaveBeenCalledTimes(1);
});
it.each([true,false])("checks the resolved fallback independently (allowed=%s)", async allowed => {
  configure(allowed ? [primary, backup] : [primary]);
  m.send.mockResolvedValueOnce(new Response("", {status:401}));
  if (allowed) {
    await expect(run()).resolves.toMatchObject({ provider:"OPENAI",model:"gpt-4o" });
    expect(m.send).toHaveBeenCalledTimes(2);
  } else {
    await expect(run()).rejects.toThrow("Team model");
    expect(m.send).toHaveBeenCalledTimes(1);
  }
});

it("blocks direct completion without a team and disallowed direct provider before send", async () => {
  const { chatCompletion } = await import("../../../services/ai-client");
  const { runWithTenant } = await import("../../../lib/tenant-context");
  await expect(runWithTenant(actor.tenantId, () => chatCompletion({...primary,apiKey:""}, "", []))).rejects.toThrow("Team model");
  await expect(withTeamActor(actor,"team", () => chatCompletion({...primary,model:"glm-4.7",apiKey:""}, "", []))).rejects.toThrow("Team model");
  expect(m.send).not.toHaveBeenCalled();
});
it("a worker without a request tenant: another tenant's rule changes nothing, its own still refuses an unbound run", async () => {
  const { runWithoutTenant } = await import("../../../lib/tenant-context");
  const work = (options = {}) => runWithoutTenant("worker:test", () => runAgentLoop({ ...input, ...options }));
  vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: "someone-else", companyId: "team", allowed: [] }]));
  await expect(work()).resolves.toMatchObject({ provider: primary.provider });
  await expect(work({ aiConfigOverride: { ...primary, apiKey: "synthetic" } })).resolves.toMatchObject({ provider: primary.provider });
  expect(m.send).toHaveBeenCalledTimes(2);
  // the second try, without native tools
  const extraTools = new Map([["probe", { name: "probe", description: "probe", inputSchema: { type: "object" as const }, handler: vi.fn() }]]);
  m.send.mockResolvedValueOnce(new Response("tools are not supported", { status: 400 }));
  await expect(work({ extraTools })).resolves.toMatchObject({ provider: primary.provider });
  expect(m.send.mock.calls.slice(2).map(c => "tools" in JSON.parse(c[1].body))).toEqual([true, false]);
  m.send.mockClear();
  configure([primary]);
  await expect(work()).rejects.toThrow("Team model");
  expect(m.send).not.toHaveBeenCalled();
});
it("an effort only the rule imposes on a model that takes none is a refusal by the rule; the caller's own keeps its error", async () => {
  configure([backup], "medium");
  const override = { aiConfigOverride: { ...backup, provider: "OPENAI" as const, apiKey: "synthetic" } };
  await expect(run(override)).rejects.toMatchObject({ statusCode: 403 });
  await expect(run({ ...override, reasoningEffort: "low" })).rejects.toMatchObject({ name: "UnsupportedReasoningEffortError" });
  expect(m.send).not.toHaveBeenCalled();
});
it("separates effective effort from the submitted value", async () => {
  await expect(run({aiConfigOverride:{...primary,apiKey:"synthetic"},reasoningEffort:"high"}))
    .resolves.toMatchObject({effectiveReasoningEffort:"medium"});
});
