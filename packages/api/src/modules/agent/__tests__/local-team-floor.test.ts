/** EKP-05: the local CLI direct path keeps the governed approval level.
 * Synthetic child process only; never invokes an installed Claude CLI. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
const m = vi.hoisted(() => ({
  spawn: vi.fn(), handler: vi.fn(), floor: vi.fn(), activity: vi.fn(), toolCall: vi.fn(), reply: "",
  meta: { riskLevel: "medium", requiresApproval: false } as Record<string, unknown>,
}));
vi.mock("node:child_process", () => ({ spawn: m.spawn }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: { activityLog: { create: m.activity }, toolCall: { create: m.toolCall }, contact: { findFirst: async () => null } } }));
vi.mock("../registry", async (original) => ({
  ...(await original<typeof import("../registry")>()),
  getTool: (name: string) => name === "synthetic_tool"
    ? { name, description: "Synthetic tool", inputSchema: { type: "object" }, handler: m.handler, meta: m.meta }
    : undefined,
}));
vi.mock("../../company/team-defaults", () => ({ effectiveAutonomy: m.floor }));
import { localApprovalRefusal, runLocalAgentLoop } from "../claude-local";

type Level = "SUPERVISED" | "BALANCED" | "AUTONOMOUS";
const scope = (autonomy: Level) => ({ tenantId: "tenant-a", companyId: "company-a", autonomy });
// The real team-defaults rule: the stricter of the agent and the floor.
const team = (floor: Level | null) => async (_t: string, _c: string, agent: Level) =>
  floor === null || agent === "SUPERVISED" ? agent : floor;

beforeEach(() => {
  vi.clearAllMocks();
  m.meta = { riskLevel: "medium", requiresApproval: false };
  m.reply = `\`\`\`tool_call\n${JSON.stringify({ tool: "synthetic_tool", input: { value: 1 } })}\n\`\`\``;
  m.handler.mockResolvedValue({ ok: true });
  m.floor.mockImplementation(team(null));
  m.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      stdin: new Writable({ write(_c, _e, callback) { callback(); }, final(callback) {
        callback();
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ result: m.reply, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
          child.emit("close", 0);
        });
      } }),
    });
    return child;
  });
});

const run = (approval?: ReturnType<typeof scope>) => runLocalAgentLoop({
  systemPrompt: "Synthetic system", userMessage: "go", toolNames: ["synthetic_tool"], maxTurns: 1, tenantId: "tenant-a",
  ...(approval ? { approval } : {}),
});

describe("EKP-05 local CLI direct path", () => {
  it("refuses a medium-risk tool for an AUTONOMOUS agent under a SUPERVISED team floor", async () => {
    m.floor.mockImplementation(team("SUPERVISED"));
    const result = await run(scope("AUTONOMOUS"));
    expect(result.turns[0].toolCalls[0].error).toContain("requires approval");
    expect(m.handler).not.toHaveBeenCalled();
    expect(m.floor).toHaveBeenCalledExactlyOnceWith("tenant-a", "company-a", "AUTONOMOUS");
  });

  it("runs the same tool when no floor is stored", async () => {
    const result = await run(scope("AUTONOMOUS"));
    expect(result.turns[0].toolCalls[0].error).toBeUndefined();
    expect(m.handler).toHaveBeenCalledOnce();
  });

  it("keeps a stricter SUPERVISED agent under a BALANCED floor (no floor read needed)", async () => {
    m.floor.mockImplementation(team("BALANCED"));
    const result = await run(scope("SUPERVISED"));
    expect(result.turns[0].toolCalls[0].error).toContain("requires approval");
    expect(m.handler).not.toHaveBeenCalled();
    expect(m.floor).not.toHaveBeenCalled();
  });

  it("refuses when the floor cannot be read", async () => {
    m.floor.mockRejectedValue(new Error("db down"));
    const result = await run(scope("BALANCED"));
    expect(result.turns[0].toolCalls[0].error).toBe("Team approval policy unavailable");
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("never reads the floor for a low-risk tool, which runs at every level", async () => {
    m.meta = { riskLevel: "low", requiresApproval: false };
    m.floor.mockImplementation(team("SUPERVISED"));
    const result = await run(scope("AUTONOMOUS"));
    expect(result.turns[0].toolCalls[0].error).toBeUndefined();
    expect(m.handler).toHaveBeenCalledOnce();
    expect(m.floor).not.toHaveBeenCalled();
  });

  it("a deploy/merge tool stays refused even for an AUTONOMOUS agent without a floor", async () => {
    m.meta = { riskLevel: "low", requiresApproval: false, alwaysRequiresApproval: true };
    const result = await run(scope("AUTONOMOUS"));
    expect(result.turns[0].toolCalls[0].error).toContain("requires approval");
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("an ungoverned call (no approval scope) is unchanged", async () => {
    m.floor.mockImplementation(team("SUPERVISED"));
    const result = await run();
    expect(result.turns[0].toolCalls[0].error).toBeUndefined();
    expect(m.handler).toHaveBeenCalledOnce();
    expect(m.floor).not.toHaveBeenCalled();
  });

  it("a deploy/merge-named tool is refused even with low-risk meta and no floor (executor upgrade mirrored)", async () => {
    const error = await localApprovalRefusal({ riskLevel: "low", requiresApproval: false } as never,
      "deploy_site", scope("AUTONOMOUS"));
    expect(error).not.toBeNull();
    expect(m.floor).not.toHaveBeenCalled();
    expect(await localApprovalRefusal({ riskLevel: "low", requiresApproval: false } as never, "deploy_site", undefined)).toBeNull();
  });

  it.each([
    ["AUTONOMOUS", null, "high", false],
    ["AUTONOMOUS", "BALANCED", "high", true],
    ["AUTONOMOUS", "BALANCED", "medium", false],
    ["BALANCED", "SUPERVISED", "medium", true],
    ["BALANCED", null, "medium", false],
  ] as const)("agent %s, floor %s, %s risk: refused = %s", async (agent, floor, riskLevel, refused) => {
    m.floor.mockImplementation(team(floor));
    const error = await localApprovalRefusal({ riskLevel, requiresApproval: false } as never, "t", scope(agent));
    expect(error !== null).toBe(refused);
  });
});

describe("EKP-05 the record of a local action", () => {
  type Audit = { runId?: string; runStepId?: string; recordCalls: boolean };
  const go = (o: { approval?: ReturnType<typeof scope>; audit?: Audit; tenantId?: string; toolNames?: string[] }) => runLocalAgentLoop({
    systemPrompt: "Synthetic system", userMessage: "go", toolNames: ["synthetic_tool"], maxTurns: 1, ...o,
  }).then(r => r.turns[0].toolCalls[0]);
  const manager = { runId: "run-a", runStepId: "step-a", recordCalls: true };
  const refused = { approval: scope("SUPERVISED"), tenantId: "tenant-a" };

  it("a sequential step writes the activity entry only: its tool_calls row comes from the step executor", async () => {
    const call = await go({ ...refused, audit: { ...manager, recordCalls: false } });
    expect(m.activity).toHaveBeenCalledExactlyOnceWith({ data: {
      tenantId: "tenant-a", actor: "system", action: "tool.refused", resource: "run", resourceId: "run-a",
      details: { toolName: "synthetic_tool", reason: call.error, mode: "local_cli", runStepId: "step-a" },
    } });
    expect(m.toolCall).not.toHaveBeenCalled();
  });

  it("a manager or worker loop also writes a never-started row, without the arguments", async () => {
    const call = await go({ ...refused, audit: manager });
    expect(m.activity).toHaveBeenCalledOnce();
    expect(m.toolCall).toHaveBeenCalledExactlyOnceWith({ data: {
      runStepId: "step-a", toolName: "synthetic_tool", input: {}, output: {}, status: "FAILED", error: call.error,
    } });
    expect(JSON.stringify([m.activity.mock.calls, m.toolCall.mock.calls])).not.toContain("value");
  });

  it("every kind of refusal is recorded, also one outside a governed run", async () => {
    for (const [meta, toolNames] of [
      [{}, ["other_tool"]], [{ requiresApproval: true }, undefined], [{ paidExternalCall: true }, undefined],
    ] as const) {
      m.activity.mockClear();
      m.meta = { riskLevel: "low", requiresApproval: false, ...meta };
      const call = await go({ tenantId: "tenant-a", ...(toolNames ? { toolNames: [...toolNames] } : {}) });
      expect(m.activity).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({
        tenantId: "tenant-a", resource: "tool_call", details: { toolName: "synthetic_tool", reason: call.error, mode: "local_cli" } }) });
    }
    m.activity.mockClear();
    expect((await go({ toolNames: ["other_tool"] })).error).toContain("allowed tool list");
    expect(m.activity).not.toHaveBeenCalled(); // no tenant, no place to record
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("a record that cannot be written leaves the refusal a refusal", async () => {
    m.activity.mockRejectedValueOnce(new Error("db down"));
    m.toolCall.mockRejectedValueOnce(new Error("db down"));
    expect((await go({ ...refused, audit: manager })).error).toContain("requires approval");
    expect(m.toolCall).toHaveBeenCalledOnce();
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("a call that ran in a manager loop is recorded once, with its outcome, and never as refused", async () => {
    const ran = { approval: scope("AUTONOMOUS"), tenantId: "tenant-a", audit: manager };
    expect(await go(ran)).toMatchObject({ output: { ok: true } });
    expect(m.handler).toHaveBeenCalledOnce();
    expect(m.toolCall).toHaveBeenCalledExactlyOnceWith({ data: { runStepId: "step-a", toolName: "synthetic_tool",
      input: { value: 1 }, output: { ok: true }, status: "COMPLETED", durationMs: expect.any(Number) } });
    m.handler.mockRejectedValueOnce(new Error("boom"));
    expect((await go(ran)).error).toBe("boom");
    expect(m.toolCall).toHaveBeenLastCalledWith({ data: expect.objectContaining({ status: "FAILED", error: "boom", output: {} }) });
    await go({ ...ran, audit: { ...manager, recordCalls: false } });
    expect(m.toolCall).toHaveBeenCalledTimes(2);
    expect(m.activity).not.toHaveBeenCalled();
  });

  it("a result the database refuses still leaves the fact that the tool ran", async () => {
    const ran = { approval: scope("AUTONOMOUS"), tenantId: "tenant-a", audit: manager };
    m.handler.mockResolvedValueOnce({ text: "a\u0000b" });
    m.toolCall.mockRejectedValueOnce(new Error("invalid text"));
    expect(await go(ran)).toMatchObject({ output: { text: "a\u0000b" } }); // the action ran whatever its record did
    expect(m.toolCall).toHaveBeenCalledTimes(2);
    expect(m.toolCall).toHaveBeenLastCalledWith({ data: { runStepId: "step-a", toolName: "synthetic_tool",
      input: { value: 1 }, output: { text: "ab" }, status: "COMPLETED", durationMs: expect.any(Number) } });
    m.toolCall.mockRejectedValue(new Error("db down"));
    expect(await go(ran)).toMatchObject({ output: { ok: true } });
    m.toolCall.mockReset();
  });

  const reply = (...calls: unknown[]) => { m.reply = calls.map(call => "```tool_call\n" + JSON.stringify(call) + "\n```").join("\n"); };

  it("a malformed name is refused and recorded, never a crash", async () => {
    reply({ tool: 123, input: {} });
    expect((await go({ ...refused, audit: manager })).error).toContain("allowed tool list");
    expect(m.toolCall).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ toolName: "(not a text)", status: "FAILED" }) });
    reply({ tool: "bad\u0000name\ud800", input: {} });
    await go({ ...refused, audit: manager });
    expect(m.toolCall).toHaveBeenLastCalledWith({ data: expect.objectContaining({ toolName: "badname\ufffd",
      error: 'Tool "badname\ufffd" is not in this agent\'s allowed tool list' }) });
  });

  it("one reply cannot flood the log: twenty rows and one with the count of the rest", async () => {
    reply(...Array.from({ length: 50 }, () => ({ tool: "other_tool", input: {} })));
    await go({ ...refused, audit: manager });
    expect(m.activity).toHaveBeenCalledTimes(21);
    expect(m.toolCall).toHaveBeenCalledTimes(21);
    expect(m.activity.mock.calls[20][0].data.details.reason).toBe("30 more refused tool calls in the same reply");
  });

  it("the record of a tenant scope refusal does not quote the id the model sent", async () => {
    reply({ tool: "synthetic_tool", input: { contactId: "quoted-value" } });
    const call = await go({ approval: scope("AUTONOMOUS"), tenantId: "tenant-a", audit: manager });
    expect(call.error).toContain("quoted-value"); // the model is told which id
    expect(m.activity).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({
      details: expect.objectContaining({ reason: "Tenant scope check refused the tool input" }) }) });
    expect(JSON.stringify([m.activity.mock.calls, m.toolCall.mock.calls])).not.toContain("quoted-value");
  });

  it("an agent without tools: the refused call is recorded before the turn fails", async () => {
    await expect(go({ ...refused, audit: manager, toolNames: [] })).rejects.toThrow("not allowed");
    expect(m.activity).toHaveBeenCalledOnce();
    expect(m.toolCall).toHaveBeenCalledOnce();
  });
});
