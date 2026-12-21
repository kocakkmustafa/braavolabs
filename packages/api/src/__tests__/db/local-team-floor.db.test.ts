/** EKP-05: the persisted company floor gates the local CLI direct path on real
 * PostgreSQL (owner and the restricted runtime role). Synthetic child process
 * only; never invokes an installed Claude CLI. */
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const m = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()), spawn: m.spawn,
}));

bindEnvToTestDb();

it.skipIf(!hasTestDb)("EKP-05: the stored team floor refuses a medium-risk tool on the local direct path", async () => {
  m.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      stdin: new Writable({ write(_c, _e, callback) { callback(); }, final(callback) {
        callback();
        queueMicrotask(() => {
          const result = `\`\`\`tool_call\n${JSON.stringify({ tool: "local_floor_probe", input: {} })}\n\`\`\``;
          child.stdout.write(JSON.stringify({ result, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
          child.emit("close", 0);
        });
      } }),
    });
    return child;
  });
  const db = makeClient();
  const tenants: string[] = [];
  try {
    const { tenantId, companyId } = await seedTenant(db, "local-floor");
    tenants.push(tenantId);
    const { registerTool } = await import("../../modules/agent/registry");
    const handler = vi.fn(async () => "ok");
    registerTool({ name: "local_floor_probe", description: "test", inputSchema: {}, handler,
      meta: { riskLevel: "medium", requiresApproval: false } });
    const { runLocalAgentLoop } = await import("../../modules/agent/claude-local");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const run = (autonomy: "AUTONOMOUS" | "BALANCED" | "SUPERVISED", tenant = tenantId) => runWithTenant(tenant, () => runLocalAgentLoop({
      systemPrompt: "Synthetic", userMessage: "go", toolNames: ["local_floor_probe"], maxTurns: 1, tenantId: tenant,
      approval: { tenantId: tenant, companyId, autonomy },
    })).then(r => r.turns[0].toolCalls[0].error ?? null);
    const setFloor = (floor: "BALANCED" | "SUPERVISED" | null) =>
      db.company.update({ where: { id: companyId }, data: { teamApprovalFloor: floor } });

    // No floor: an AUTONOMOUS agent runs the medium-risk tool; a SUPERVISED agent never does.
    expect(await run("AUTONOMOUS")).toBeNull();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await run("SUPERVISED")).toContain("requires approval");

    await setFloor("SUPERVISED");
    expect(await run("AUTONOMOUS")).toContain("requires approval");
    expect(await run("BALANCED")).toContain("requires approval");
    expect(handler).toHaveBeenCalledTimes(1);

    // A BALANCED floor does not gate medium risk, and never relaxes a SUPERVISED agent.
    await setFloor("BALANCED");
    expect(await run("AUTONOMOUS")).toBeNull();
    expect(await run("SUPERVISED")).toContain("requires approval");
    expect(handler).toHaveBeenCalledTimes(2);

    // A company outside the bound tenant cannot be read: refused, never allowed.
    const other = await seedTenant(db, "local-floor-other");
    tenants.push(other.tenantId);
    await setFloor(null);
    expect(await run("AUTONOMOUS", other.tenantId)).toBe("Team approval policy unavailable");
    expect(handler).toHaveBeenCalledTimes(2);
  } finally {
    await dropTenants(db, tenants);
    await db.$disconnect();
  }
});
