/**
 * EKP-05: a local CLI action leaves its record on real PostgreSQL (owner, and the restricted runtime role), in both
 * paths: the sequential step executor and the manager loop with its worker. The company floor refuses the medium-risk
 * tool; the low-risk one runs. Synthetic child process only: an installed Claude CLI is never started.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

type Call = { tool: string; input: Record<string, unknown> };
const m = vi.hoisted(() => ({ spawn: vi.fn(), turns: { sequential: [], manager: [], worker: [] } as Record<string, unknown[][]> }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()), spawn: m.spawn,
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

bindEnvToTestDb();
process.env.LLM_PROVIDER = "local";

const SECRET = "refused-argument-value";
const refusedCall: Call = { tool: "local_log_medium", input: { note: SECRET } };
const allowedCall: Call = { tool: "local_log_low", input: { note: "ran" } };

(hasTestDb ? describe : describe.skip)("EKP-05: the record of a local CLI action", () => {
  let db: PrismaClient;
  let seed: Seed;
  const medium = vi.fn(async () => "never");
  const low = vi.fn(async (): Promise<unknown> => ({ ok: true }));

  beforeAll(async () => {
    m.spawn.mockImplementation((_command: string, args: string[]) => {
      let stdin = "";
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
        stdin: new Writable({ write(chunk, _e, callback) { stdin += String(chunk); callback(); }, final(callback) {
          callback();
          queueMicrotask(() => {
            const prompt = `${args.join("\n")}\n${stdin}`;
            const who = ["sequential", "manager", "worker"].find((name) => prompt.includes(`role-of-${name}`))!;
            const calls = m.turns[who].shift() ?? [];
            const result = calls.map((call) => `\`\`\`tool_call\n${JSON.stringify(call)}\n\`\`\``).join("\n") || "done";
            child.stdout.write(JSON.stringify({ result, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
            child.emit("close", 0);
          });
        } }),
      });
      return child;
    });
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "local-log");
    await db.company.update({ where: { id: seed.companyId }, data: { teamApprovalFloor: "SUPERVISED" } });
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: "local_log_medium", description: "test", inputSchema: {}, handler: medium, meta: { riskLevel: "medium", requiresApproval: false } });
    registerTool({ name: "local_log_low", description: "test", inputSchema: {}, handler: low, meta: { riskLevel: "low", requiresApproval: false } });
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { medium.mockClear(); low.mockClear(); });

  const agent = async (role: string) => (await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: role, role,
    systemPrompt: `role-of-${role}`, tools: ["local_log_medium", "local_log_low"], autonomy: "AUTONOMOUS" } })).id;
  const refusals = (runId: string) => db.activityLog.findMany({
    where: { tenantId: seed.tenantId, action: "tool.refused", resource: "run", resourceId: runId } });
  const callsOf = (runStepId: string) => db.toolCall.findMany({ where: { runStepId, runStep: { run: { tenantId: seed.tenantId } } }, orderBy: { toolName: "asc" } });

  it("sequential step: one activity entry for the refusal, one tool_calls row for each call", async () => {
    await agent("sequential");
    m.turns.sequential = [[refusedCall, allowedCall]];
    const runId = await seedRun(db, seed, "RUNNING");
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const step = await runWithTenant(seed.tenantId, () => executeStep(runId, { name: "work", agentRole: "sequential", order: 0 }, 0, {}));

    expect(medium).not.toHaveBeenCalled();
    expect(low).toHaveBeenCalledOnce();
    const log = await refusals(runId);
    expect(log).toHaveLength(1);
    expect(log[0].details).toEqual({ toolName: "local_log_medium", mode: "local_cli", runStepId: step.stepId,
      reason: expect.stringContaining("requires approval") });
    expect(JSON.stringify(log)).not.toContain(SECRET);
    expect((await callsOf(step.stepId)).map((row) => [row.toolName, row.status])).toEqual([
      ["local_log_low", "COMPLETED"], ["local_log_medium", "FAILED"]]);
  });

  it("manager run: the manager's and its worker's calls are each recorded once, on their own step", async () => {
    const managerAgentId = await agent("manager");
    const workerId = await agent("worker");
    const pipeline = await db.pipeline.update({ where: { id: seed.pipelineId },
      data: { pipelineType: "HIERARCHICAL", managerAgentId, steps: [{ name: "w", agentRole: "worker", order: 0 }] } });
    m.turns.manager = [[refusedCall, allowedCall, { tool: "delegate", input: { agentId: workerId, task: "part" } }]];
    m.turns.worker = [[refusedCall, allowedCall]];
    // PostgreSQL refuses a NUL in a text or a key: the row of a tool that ran is kept, cleaned.
    low.mockResolvedValue({ ok: true, list: [{ "a\u0000b": "c\u0000d" }] });
    const runId = await seedRun(db, seed, "RUNNING");
    const { processHierarchicalRun } = await import("../../modules/pipeline/hierarchical-runner");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(seed.tenantId, () => processHierarchicalRun({ runId, tenantId: seed.tenantId, pipeline, input: "go" }));

    expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("COMPLETED");
    expect(medium).not.toHaveBeenCalled();
    expect(low).toHaveBeenCalledTimes(2);
    const steps = await db.runStep.findMany({ where: { runId, run: { tenantId: seed.tenantId } } });
    expect(steps.map((step) => step.agentId).sort()).toEqual([managerAgentId, workerId].sort());
    const log = await refusals(runId);
    expect(log.map((row) => (row.details as { runStepId: string }).runStepId).sort()).toEqual(steps.map((step) => step.id).sort());
    for (const step of steps) {
      const rows = await callsOf(step.id);
      expect(rows).toEqual([
        expect.objectContaining({ toolName: "local_log_low", status: "COMPLETED", input: { note: "ran" }, output: { ok: true, list: [{ ab: "cd" }] }, durationMs: expect.any(Number) }),
        expect.objectContaining({ toolName: "local_log_medium", status: "FAILED", input: {}, durationMs: null, error: expect.stringContaining("requires approval") }),
      ]);
    }
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });
});
