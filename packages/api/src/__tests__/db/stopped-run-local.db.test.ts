// A run that is paused or cancelled while the local program answers: no tool starts, and after a pause the tool runs once. Real
// runner, executor, loop and PostgreSQL; stood in: the program itself, push.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

const program = vi.hoisted(() => ({ turns: [] as object[][], asked: 0, during: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
      stdin: new Writable({ write: (_chunk, _encoding, next) => next(), final(next) {
        next();
        void (async () => {
          program.asked++;
          const calls = program.turns.shift() ?? [];
          await program.during?.();
          child.stdout.write(JSON.stringify({ result: calls.map(call => `\`\`\`tool_call\n${JSON.stringify(call)}\n\`\`\``).join("\n") || "## Reasoning\ndone",
            total_cost_usd: 0.001, usage: { input_tokens: 1, output_tokens: 1 } }));
          setImmediate(() => child.emit("close", 0));
        })();
      } }) });
    return child;
  },
}));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
bindEnvToTestDb();
process.env.LLM_PROVIDER = "local";

describe.skipIf(!hasTestDb)("a stopped run on the local program", () => {
  let db: ReturnType<typeof makeClient>;
  const tenants: string[] = [];
  const act = vi.fn(async (): Promise<unknown> => ({ ok: true }));
  beforeAll(async () => {
    db = makeClient();
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: "halt_local", description: "probe", inputSchema: { type: "object" }, handler: act });
  });
  beforeEach(() => { act.mockClear(); program.asked = 0; program.turns = []; program.during = undefined; });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); });

  const SWITCHES: [string, string[]][] = [["no switch", []], ["RUN_SINGLE_OWNER", ["RUN_SINGLE_OWNER"]], ["RUN_SINGLE_OWNER + JOB_STATE_DUAL_WRITE", ["RUN_SINGLE_OWNER", "JOB_STATE_DUAL_WRITE"]]];
  const start = async (names: string[]) => {
    for (const name of names) vi.stubEnv(name, "true");
    const seed = await seedTenant(db, "haltlocal");
    tenants.push(seed.tenantId);
    await db.agent.create({ data: { companyId: seed.companyId, name: "operator", role: "operator", systemPrompt: "", tools: ["halt_local"] as never } });
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "s", agentRole: "operator", order: 0 }] as never } });
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    const { processRun } = await import("../../modules/pipeline/runner");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    program.turns = [[{ tool: "halt_local", input: { q: "a" } }]];
    return {
      work: () => runWithoutTenant("worker:pipeline-runs", () => processRun({ id: randomUUID(), data: { runId, tenantId: seed.tenantId }, attemptsMade: 0, opts: { attempts: 1 } } as never)),
      set: (status: "PAUSED" | "CANCELLED" | "RUNNING") => db.run.update({ where: { id: runId }, data: { status, state: status } }),
      run: () => db.run.findUniqueOrThrow({ where: { id: runId } }),
      steps: () => db.runStep.findMany({ where: { runId }, orderBy: { createdAt: "asc" } }),
    };
  };

  it.each(SWITCHES)("a pause: no tool starts, no trace of one is left, and after going on it runs once (%s)", async (_name, names) => {
    const s = await start(names);
    program.during = async () => { program.during = undefined; await s.set("PAUSED"); };
    await s.work();
    expect(act).not.toHaveBeenCalled();
    expect((await s.run()).status).toBe("PAUSED");
    expect((await s.steps()).map(step => [step.status, step.outsideActionAt])).toEqual([["PENDING", null]]);
    program.turns = [[{ tool: "halt_local", input: { q: "a" } }]];
    await s.set("RUNNING");
    await s.work();
    expect(act).toHaveBeenCalledTimes(1);
    expect(await s.run()).toMatchObject({ status: "COMPLETED", error: null });
  }, 30_000);

  it.each(SWITCHES)("a cancelled run: no tool starts and the program is not asked again (%s)", async (_name, names) => {
    const s = await start(names);
    program.during = async () => { program.during = undefined; await s.set("CANCELLED"); };
    await s.work();
    expect(act).not.toHaveBeenCalled();
    expect(program.asked).toBe(1);
    expect((await s.run()).status).toBe("CANCELLED");
    expect((await s.steps()).map(step => step.status)).not.toContain("COMPLETED");
  }, 30_000);
});
