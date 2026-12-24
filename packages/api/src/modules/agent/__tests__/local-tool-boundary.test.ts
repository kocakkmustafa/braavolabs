/** Actual local platform parser/dispatch, synthetic child process only.
 * Never invokes an installed Claude CLI or tests its internal tool permissions. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
const m = vi.hoisted(() => ({spawn: vi.fn(), handler: vi.fn(), reply: "", sent: [] as string[], usage: undefined as unknown, requiresApproval: false}));
vi.mock("node:child_process", () => ({spawn: m.spawn}));
vi.mock("../../../lib/logger", () => ({logger: {info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn()}}));
vi.mock("../registry", () => ({getTool: (name: string) => name === "synthetic_tool" ? {
  name, description: "Synthetic tool", inputSchema: {type: "object"}, handler: m.handler,
  meta: {requiresApproval: m.requiresApproval},
} : name === "list_webhook_targets" ? {
  name, description: "Targets", inputSchema: {type: "object"}, handler: m.handler, meta: {requiresApproval: false, injectTenantId: true},
} : undefined, requiresApprovalForAutonomy: () => false}));
vi.mock("../../company/team-defaults", () => ({effectiveAutonomy: async () => "BALANCED"}));
import { runLocalAgentLoop } from "../claude-local";
beforeEach(() => {
  vi.clearAllMocks(); m.sent = []; m.reply = "Plain reply"; m.usage = {input_tokens: 1, output_tokens: 1}; m.requiresApproval = false; m.handler.mockResolvedValue({ok: true});
  m.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      stdin: new Writable({write(chunk, _encoding, callback) {m.sent.push(String(chunk)); callback();}, final(callback) {
        callback(); queueMicrotask(() => {child.stdout.write(JSON.stringify({result: m.reply, total_cost_usd: 0.001, usage: m.usage})); child.emit("close", 0);});
      }}),
    });
    return child;
  });
});
const block = (input: unknown) => "```tool_call\n" + JSON.stringify({tool: "synthetic_tool", input}) + "\n```";
const run = (toolNames: string[] = []) => runLocalAgentLoop({systemPrompt: "Synthetic system", userMessage: "Synthetic question", toolNames, maxTurns: 1});
it.each([
  ["a governed run", {approval: {tenantId: "t1", companyId: "co-1", autonomy: "BALANCED" as const}}, "co-1"],
  ["an ungoverned call with a company", {companyId: "co-2"}, "co-2"],
  ["no company", {}, null],
])("AJS-12: the webhook target list runs for the acting company: %s", async (_name, scope, companyId) => {
  m.reply = "```tool_call\n" + JSON.stringify({tool: "list_webhook_targets", input: {}}) + "\n```";
  await runLocalAgentLoop({systemPrompt: "s", userMessage: "u", toolNames: ["list_webhook_targets"], maxTurns: 1, tenantId: "t1", ...scope});
  expect(m.handler).toHaveBeenCalledWith({tenantId: "t1", companyId});
});
describe("local platform tool dispatch boundary", () => {
  it.each([{input: {}}, {input: []}, {input: {companyId: "synthetic-company"}}])("rejects a fenced call with $input when no tools were requested", async ({input}) => {
    m.reply = block(input);
    const observed = await run().then(() => ({rejected: false, message: ""}), error => ({rejected: true, message: error.message}));
    expect({rejected: observed.rejected, registryCalls: m.handler.mock.calls.length}).toEqual({rejected: true, registryCalls: 0});
    expect(observed.message).toContain("Tool calls are not allowed");
    expect(m.handler).not.toHaveBeenCalled(); expect(m.spawn).toHaveBeenCalledOnce();
  });
  it("rejects multiple valid blocks even when another block is malformed", async () => {
    m.reply = "```tool_call\n{ invalid }\n```\n" + block({}) + "\n" + block({second: true});
    await expect(run()).rejects.toThrow("Tool calls are not allowed"); expect(m.handler).not.toHaveBeenCalled();
  });
  it.each([
    [undefined, null, null],
    [{ input_tokens: 5 }, 5, null],
    [{ input_tokens: 0, output_tokens: 0 }, 0, 0],
  ] as const)("BRA-209: local CLI reports incomplete usage %j without changing numeric totals", async (usage, input, output) => {
    m.usage = usage;
    const onUsage = vi.fn();
    const result = await runLocalAgentLoop({ systemPrompt: "test", userMessage: "go", toolNames: [], maxTurns: 1, onUsage });
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(input, output);
    expect(result).toMatchObject({ totalCostUsd: 0.001, totalInputTokens: input ?? 0, totalOutputTokens: output ?? 0 });
  });

  it("BRA-210: a second turn failure retains the paid first turn before tool dispatch", async () => {
    const onUsage = vi.fn();
    const onPaid = vi.fn();
    m.reply = block({});
    m.handler.mockImplementationOnce(async () => {
      m.spawn.mockImplementationOnce(() => { throw new Error("second turn unavailable"); });
      return { ok: true };
    });
    await expect(runLocalAgentLoop({
      systemPrompt: "Synthetic system", userMessage: "go", toolNames: ["synthetic_tool"], maxTurns: 2, onPaid, onUsage,
    })).rejects.toThrow("second turn unavailable");
    expect(m.spawn).toHaveBeenCalledTimes(2);
    expect(onPaid).toHaveBeenCalledExactlyOnceWith(0.001);
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(1, 1);
    expect(onUsage.mock.invocationCallOrder[0]).toBeLessThan(m.handler.mock.invocationCallOrder[0]);
    expect(onPaid.mock.invocationCallOrder[0]).toBeLessThan(m.handler.mock.invocationCallOrder[0]);
  });
  it("BRA-210 / BRA-358: an exact-budget turn reports its cost once and never starts another", async () => {
    const onPaid = vi.fn();
    m.reply = block({});
    const result = await runLocalAgentLoop({
      systemPrompt: "Synthetic system", userMessage: "go", toolNames: ["synthetic_tool"],
      budgetUsd: 0.001, maxTurns: 2, onPaid,
    });
    expect(result.totalCostUsd).toBe(0.001);
    expect(onPaid).toHaveBeenCalledExactlyOnceWith(0.001);
    expect(m.spawn).toHaveBeenCalledOnce();
  });
  it("keeps a clean reply tools-free", async () => {
    const result = await run(); expect(result.finalContent).toBe("Plain reply"); expect(result.totalToolCalls).toBe(0);
    expect(m.handler).not.toHaveBeenCalled(); expect(m.spawn).toHaveBeenCalledOnce();
  });
  it("preserves execution for a configured named tool", async () => {
    m.reply = block({value: "synthetic"}); const result = await run(["synthetic_tool"]);
    expect(m.handler).toHaveBeenCalledWith({value: "synthetic"}); expect(result.totalToolCalls).toBe(1);
  });
  it("preserves spend approval blocking for a configured tool", async () => {
    m.requiresApproval = true; m.reply = block({}); const result = await run(["synthetic_tool"]);
    expect(result.turns[0].toolCalls[0].error).toContain("spend approval"); expect(m.handler).not.toHaveBeenCalled();
  });
  it("preserves the ungoverned company/tenant boundary for a configured tool", async () => {
    m.reply = block({companyId: "synthetic-company"}); const result = await run(["synthetic_tool"]);
    expect(result.turns[0].toolCalls[0].error).toContain("tenant-scoped pipeline"); expect(m.handler).not.toHaveBeenCalled();
  });
  it("SEC-BRA-06c: rejects a registered tool outside the configured toolNames", async () => {
    m.reply = block({value: "synthetic"}); const result = await run(["other_tool"]);
    expect(result.turns[0].toolCalls[0].error).toContain("not in this agent's allowed tool list"); expect(m.handler).not.toHaveBeenCalled();
  });
  it("SEC-BRA-06c: refuses secondary tenant ids in local mode (no acting tenant)", async () => {
    m.reply = block({dealId: "victim-deal"}); const result = await run(["synthetic_tool"]);
    expect(result.turns[0].toolCalls[0].error).toContain("tenant-scoped pipeline"); expect(m.handler).not.toHaveBeenCalled();
  });
});

describe("BRA-316 local replay boundaries", () => {
  it.each([false, true])("stops after takeover (already billed = %s)", async (billed) => {
    let active = billed;
    const onUsage = vi.fn();
    const onPaid = vi.fn(() => { active = false; });
    m.reply = block({});
    await expect(runLocalAgentLoop({
      systemPrompt: "Synthetic system", userMessage: "go", toolNames: ["synthetic_tool"],
      maxTurns: 2, onPaid, onUsage,
      assertResumeClaim: async () => { if (!active) throw new Error("claim lost"); },
    })).rejects.toThrow("claim lost");
    expect(m.handler).not.toHaveBeenCalled();
    expect(m.spawn).toHaveBeenCalledTimes(Number(billed));
    expect(onPaid).toHaveBeenCalledTimes(Number(billed));
    expect(onUsage).toHaveBeenCalledTimes(Number(billed));
    if (billed) expect(onUsage).toHaveBeenCalledWith(1, 1);
  });
});

describe("ONY-09 d: the local program under EGRESS_RULES_ENFORCE", () => {
  it("ON: refuses with a clear reason before starting it, without a charge; OFF: starts it", async () => {
    const onPaid = vi.fn();
    const go = () => runLocalAgentLoop({ systemPrompt: "s", userMessage: "go", toolNames: [], maxTurns: 1, onPaid });
    try {
      vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
      await expect(go()).rejects.toThrow("LLM_PROVIDER=local is refused while EGRESS_RULES_ENFORCE is on");
      expect(m.spawn).not.toHaveBeenCalled();
      expect(onPaid).not.toHaveBeenCalled();
      vi.stubEnv("EGRESS_RULES_ENFORCE", "false");
      await expect(go()).resolves.toMatchObject({ finalContent: "Plain reply" });
      expect(m.spawn).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });
});
it("EK1-06: with the switch the local program reads marks, and the tool gets the value", async () => {
  vi.stubEnv("MODEL_TEXT_MASKING", "true");
  try {
    const mark = (await import("../../../lib/personal-data")).personalDataMask([]).mask("ada@example.com");
    m.reply = block({ to: mark });
    await runLocalAgentLoop({ systemPrompt: "s", userMessage: "Write to ada@example.com", toolNames: ["synthetic_tool"], maxTurns: 1 });
    expect(m.sent.join("")).toContain(`Write to ${mark}`);
    expect(m.sent.join("")).not.toContain("ada@example.com");
    expect(m.handler).toHaveBeenCalledWith({ to: "ada@example.com" });
  } finally { vi.unstubAllEnvs(); }
});
