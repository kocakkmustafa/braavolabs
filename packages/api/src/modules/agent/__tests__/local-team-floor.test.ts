/** EKP-05: the local CLI direct path keeps the governed approval level.
 * Synthetic child process only; never invokes an installed Claude CLI. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
const m = vi.hoisted(() => ({
  spawn: vi.fn(), handler: vi.fn(), floor: vi.fn(), reply: "",
  meta: { riskLevel: "medium", requiresApproval: false } as Record<string, unknown>,
}));
vi.mock("node:child_process", () => ({ spawn: m.spawn }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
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
