/** A stopped run on the local program: no tool starts. Real loop and dispatch, synthetic child process and database. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";

const m = vi.hoisted(() => ({
  spawn: vi.fn(), handler: vi.fn(), status: vi.fn<() => string | null | Promise<string>>(), hard: vi.fn(async () => false),
  replies: [] as string[], onReply: (() => {}) as (turn: number) => void, turn: 0,
}));
vi.mock("node:child_process", () => ({ spawn: m.spawn }));
vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "local" } }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: { run: { findFirst: async (query: { where: unknown }) => {
  expect(query.where).toEqual({ id: "run-A", pipeline: { company: { tenantId: "tenant-A" } } });
  const status = await m.status();
  return status === null ? null : { status };
} } } }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../governance/engine", () => ({ hardStopped: m.hard }));
vi.mock("../registry", () => ({
  getTool: (name: string) => ({ name, description: "Synthetic tool", inputSchema: { type: "object" }, handler: m.handler, meta: { requiresApproval: false } }),
  getAnthropicTools: () => [], requiresApprovalForAutonomy: () => false,
}));
vi.mock("../../company/team-defaults", () => ({ effectiveAutonomy: async () => "BALANCED" }));
vi.mock("../tool-executor", () => ({ executeTool: vi.fn(), guardUngovernedTenantScope: async () => null, ungovernedPaidRefusal: () => null }));
vi.mock("../../run/run-owner", async (original) => ({ ...await original<typeof import("../../run/run-owner")>(), noteOutsideAction: vi.fn() }));

import { HandoffInterrupt, runAgentLoop, type AgentGovContext } from "../claude";
import { ResumeClaimError } from "../resume-claim";

const block = (n: number) => "```tool_call\n" + JSON.stringify({ tool: "synthetic_tool", input: { n } }) + "\n```";
const gov: AgentGovContext = { tenantId: "tenant-A", runId: "run-A", companyId: "co-A", runStepId: "step-A", sequential: true };
const go = (extra: Partial<AgentGovContext> = {}) => runAgentLoop({
  systemPrompt: "test", userMessage: "go", toolNames: ["synthetic_tool"], tenantId: "tenant-A", maxTurns: 3, govContext: { ...gov, ...extra },
});

beforeEach(() => {
  vi.clearAllMocks();
  m.turn = 0; m.onReply = () => {}; m.replies = [block(1), "done"];
  m.status.mockReturnValue("RUNNING"); m.hard.mockResolvedValue(false); m.handler.mockResolvedValue({ ok: true });
  m.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      stdin: new Writable({ write: (_chunk, _encoding, next) => next(), final(next) {
        next();
        queueMicrotask(() => {
          const turn = m.turn++;
          m.onReply(turn);
          child.stdout.write(JSON.stringify({ result: m.replies[turn] ?? "done", total_cost_usd: 0.001, usage: { input_tokens: 1, output_tokens: 1 } }));
          child.emit("close", 0);
        });
      } }),
    });
    return child;
  });
});

/** The run gets this status while the model writes its answer number `turn`. */
const stopDuring = (turn: number, status: string | null) => {
  m.onReply = (at) => { if (at === turn) m.status.mockReturnValue(status); };
};

describe("a run that is stopped while the local program answers", () => {
  it("a run at work calls its tool and finishes", async () => {
    await expect(go()).resolves.toMatchObject({ finalContent: "done", totalToolCalls: 1 });
    expect(m.handler).toHaveBeenCalledOnce();
  });

  it.each(["PAUSED", "CANCELLED"])("%s: the tool is not started and the step is handed over", async (status) => {
    stopDuring(0, status);
    const error = await go().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HandoffInterrupt);
    expect(error).toMatchObject({ runStatus: status });
    expect(m.handler).not.toHaveBeenCalled();
    expect(m.spawn).toHaveBeenCalledOnce();
  });

  it("a hard stop counts, a run that only a parallel step ended does not", async () => {
    stopDuring(0, "FAILED");
    await expect(go()).resolves.toMatchObject({ finalContent: "done" });
    expect(m.handler).toHaveBeenCalledOnce();
    m.turn = 0; m.handler.mockClear(); m.status.mockReturnValue("RUNNING"); m.hard.mockResolvedValue(true);
    await expect(go()).rejects.toBeInstanceOf(HandoffInterrupt);
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("a repeated step works on a run that is over", async () => {
    m.hard.mockResolvedValue(true);
    stopDuring(0, "FAILED");
    await go({ rerun: { status: "FAILED", startedAt: new Date(0) } as never });
    expect(m.handler).toHaveBeenCalledOnce();
  });

  it("a run that cannot be read starts no tool", async () => {
    stopDuring(0, null);
    await expect(go()).rejects.toBeInstanceOf(ResumeClaimError);
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("after the first action a pause lets the step finish, and a cancelled run still starts nothing more", async () => {
    m.replies = [block(1), block(2), "done"];
    stopDuring(1, "PAUSED");
    await expect(go()).resolves.toMatchObject({ finalContent: "done" });
    expect(m.handler).toHaveBeenCalledTimes(2);
    m.turn = 0; m.handler.mockClear(); m.status.mockReturnValue("RUNNING");
    stopDuring(1, "CANCELLED");
    await expect(go()).rejects.toMatchObject({ runStatus: "CANCELLED" });
    expect(m.handler).toHaveBeenCalledOnce();
  });

  it("the calls of one turn meet a pause together: all start or none", async () => {
    m.replies = [block(1) + "\n" + block(2), "done"];
    const answers = (first: string, second: string) => {
      let asked = 0;
      m.status.mockImplementation(() => m.turn !== 1 || ++asked > 2 ? "RUNNING" : asked === 1 ? new Promise<string>((resolve) => { setTimeout(() => resolve(first), 30); }) : second);
    };
    answers("RUNNING", "PAUSED");
    await expect(go()).resolves.toMatchObject({ finalContent: "done" });
    expect(m.handler).toHaveBeenCalledTimes(2);
    m.turn = 0; m.handler.mockClear();
    answers("PAUSED", "RUNNING");
    await expect(go()).rejects.toMatchObject({ runStatus: "PAUSED" });
    expect(m.handler).not.toHaveBeenCalled();
  });

  it("the step ends only when a tool that is already at work has ended", async () => {
    m.replies = [block(1) + "\n" + block(2)];
    let ended = false;
    m.handler.mockImplementation(() => new Promise((resolve) => { setTimeout(() => { ended = true; resolve({ ok: true }); }, 60); }));
    let asked = 0;
    m.status.mockImplementation(() => m.turn === 1 && ++asked > 1 ? "CANCELLED" : "RUNNING"); // the second call of the turn meets the stop
    await expect(go()).rejects.toMatchObject({ runStatus: "CANCELLED" });
    expect(ended).toBe(true);
    expect(m.handler).toHaveBeenCalledOnce();
  });
});
