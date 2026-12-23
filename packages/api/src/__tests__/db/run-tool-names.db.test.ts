/**
 * MAL-12 (BRA-502) — the names of the tools a run called, on real PostgreSQL with many calls: the database gives back one
 * row a tool and never more than the limit, and a run over the limit is refused, not judged by a part of its tools.
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHasNothingToCheck, toolNamesOfRun } from "../../modules/run/machine-check";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const CALLS = 5_000;

describe.skipIf(!hasTestDb)("tool names of a run with many calls", () => {
  const db = makeClientOrNone(makeClient);
  // The role the server uses (the restricted one in the second CI pass), with its statements kept.
  const app = makeClientOrNone(() => new PrismaClient({ log: [{ emit: "event", level: "query" }] }));
  const sql: string[] = [];
  let seed: Seed;
  let peer: Seed;

  const asTenant = <T>(tenantId: string, read: (tx: Prisma.TransactionClient) => Promise<T>) => app.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    sql.length = 0;
    return read(tx);
  }, { timeout: 30_000, maxWait: 20_000 });
  const oneLimitedRead = () => {
    const reads = sql.filter((q) => q.includes("tool_calls"));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/GROUP BY .*tool_name.* LIMIT /s);
  };
  /** A finished run whose agent has one harmless tool, with one step and the given calls, a millisecond apart. */
  const makeRun = async (names: readonly string[], status: (i: number) => "COMPLETED" | "FAILED" = () => "COMPLETED") => {
    const runId = await seedRun(db, seed, "COMPLETED", "COMPLETED");
    const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "A", role: "writer", systemPrompt: "synthetic", tools: ["create_draft"] } });
    const step = await db.runStep.create({ data: {
      runId, agentId: agent.id, stepIndex: 0, name: "S", reasoning: "synthetic", status: "COMPLETED", output: { provider: "ANTHROPIC" },
    } });
    await db.jobReceipt.create({ data: { runId, tenantId: seed.tenantId, outcome: "COMPLETED", evidence: [], approvalIds: [], contentHash: "a".repeat(64) } });
    const start = Date.UTC(2026, 0, 1);
    const rows = names.map((toolName, i) => ({ runStepId: step.id, toolName, status: status(i), createdAt: new Date(start + i) }));
    for (let i = 0; i < rows.length; i += 5_000) await db.toolCall.createMany({ data: rows.slice(i, i + 5_000) });
    return runId;
  };

  beforeAll(async () => {
    app.$on("query", (e) => { sql.push(e.query); });
    seed = await seedTenant(db, "tool-names");
    peer = await seedTenant(db, "tool-names-peer");
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, peer.tenantId]);
    await Promise.all([db.$disconnect(), app.$disconnect()]);
  });

  it("asks the database for one row a tool, with a limit", async () => {
    const names = ["web_research_deep", "crm_search_contacts", "create_draft"];
    const runId = await makeRun(Array.from({ length: CALLS }, (_, i) => names[i % 3]!), (i) => (i % 3 === 2 ? "FAILED" : "COMPLETED"));
    const { tenantId } = seed;
    expect(await asTenant(tenantId, (tx) => toolNamesOfRun(tx, runId, tenantId, 200))).toEqual(names); // first called first
    oneLimitedRead();
    expect(await asTenant(tenantId, (tx) => toolNamesOfRun(tx, runId, tenantId, 200, "COMPLETED"))).toEqual(names.slice(0, 2));
    oneLimitedRead();
    expect(await asTenant(tenantId, (tx) => runHasNothingToCheck(tx, runId, tenantId))).toBe(true);
    oneLimitedRead();
    // The query names the tenant itself, beside the row policies.
    expect(await asTenant(tenantId, (tx) => toolNamesOfRun(tx, runId, peer.tenantId, 200))).toEqual([]);
    expect(await asTenant(peer.tenantId, (tx) => runHasNothingToCheck(tx, runId, peer.tenantId))).toBe(false);
  }, 60_000);

  it("gives nothing for a run with more different tools than the limit", async () => {
    const names = Array.from({ length: 501 }, (_, i) => `tool_${i}`);
    const runId = await makeRun(names);
    const { tenantId } = seed;
    expect(await asTenant(tenantId, (tx) => toolNamesOfRun(tx, runId, tenantId, 500))).toBeNull();
    expect(await asTenant(tenantId, (tx) => toolNamesOfRun(tx, runId, tenantId, 501))).toEqual(names);
  });
});

/** Without a test database the suite is skipped and no client is made. */
function makeClientOrNone<C>(make: () => C): C {
  return hasTestDb ? make() : (null as unknown as C);
}
