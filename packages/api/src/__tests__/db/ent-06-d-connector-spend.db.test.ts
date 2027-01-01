/**
 * ENT-06 d (BRA-489): the running cost of a connector install lives in `tenant_connector_spend`. Real Postgres with the real
 * triggers and policies, a fake MCP transport. Runs as the schema owner and as aicos_app.
 *
 *   C1  the migration's own copy gives every install the amount the old column has, also zero
 *   C2  writer OFF: old column and new table agree after each call, in a queue worker too; the cap holds
 *   C3  writer ON: the new table only, the install row is not touched; the cap holds
 *   C4  old and new writers side by side lose nothing and count nothing twice
 *   C5  the way back copies the amount over once, however often it runs
 *   C6  a row that cannot be seen reads as "cap reached", never as nothing spent; the policy hides it from everyone else
 *   C7  a paid call may cost what is left of the cap, one open call per install (ENT-06 e)
 *   C8  costs below one cent add up until the cap stops the next call; an unpriced install stays off after one
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, waitOutMonthEnd } from "./db-harness";

bindEnvToTestDb();
const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: wire }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

const sql = (path: string) => readFileSync(new URL("../../../../db/" + path, import.meta.url), "utf8").replace(/^\s*--.*$/gm, "");
const SERVER = "https://mcp.ent06d.example.test";

describe.skipIf(!hasTestDb)("ENT-06 d connector spend table", () => {
  waitOutMonthEnd();
  let db: PrismaClient;
  let tenantId: string;
  let connectorId: string;
  let slug: string;
  let installId: string;
  const tenants: string[] = [];
  const slugs: string[] = [];
  let tools: typeof import("../../modules/marketplace/dynamic-tools");
  let store: typeof import("../../modules/marketplace/connector-spend-store");
  let asWorker: <T>(fn: () => Promise<T>) => Promise<T>;
  let asTenant: <T>(fn: () => Promise<T>) => Promise<T>;
  let sealed: (profile: string) => string;

  beforeAll(async () => {
    db = makeClient();
    tools = await import("../../modules/marketplace/dynamic-tools");
    store = await import("../../modules/marketplace/connector-spend-store");
    const { runWithTenant, runWithoutTenant } = await import("../../lib/tenant-context");
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    asWorker = fn => runWithoutTenant("worker:test", fn);
    asTenant = fn => runWithTenant(tenantId, fn);
    sealed = profile => encrypt(JSON.stringify({ apiKey: "synthetic-only" }), connectorAad(tenantId, connectorId, profile));
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.connector.deleteMany({ where: { slug: { in: slugs } } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    for (const flag of ["CONNECTOR_SPEND_TABLE", "MCP_SPEND_PARITY", "MCP_RUN_AUTHORITY", "PROVIDER_SPEND_CAP"]) vi.stubEnv(flag, "false");
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    wire.mockReset().mockResolvedValue({ content: [], meta: { costUsd: 1.25 } });
    ({ tenantId } = await seedTenant(db, "ent06d"));
    tenants.push(tenantId);
    slug = "ent06d-" + randomUUID().slice(0, 8);
    slugs.push(slug);
    ({ id: connectorId } = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: SERVER + "/mcp" } }));
    installId = await install("default", 4);
  });
  afterEach(() => vi.unstubAllEnvs());

  const install = async (profile: string, spendCapUsd: number | null = null) => (await db.tenantConnector.create({ data: {
    tenantId, connectorId, profile, spendCapUsd, audience: SERVER, encryptedCredentials: sealed(profile),
    cachedToolsManifest: [{ name: "read", description: "Read data" }] } })).id;
  const call = () => tools.executeMcpTool(tenantId, slug, "read", {}) as Promise<{ error?: string }>;
  const listed = () => tools.listConnectorToolsForTenant(tenantId);
  const amounts = async (conn: Pick<PrismaClient, "$queryRaw"> = db) => {
    const [row] = await conn.$queryRaw<{ old: Prisma.Decimal; now: Prisma.Decimal; version: string }[]>`
      SELECT i.spend_usd AS old, s.spend_usd AS now, i.xmin::text AS version
      FROM tenant_connectors i JOIN tenant_connector_spend s ON s.installation_id = i.id WHERE i.id = ${installId}`;
    // by value: the old column keeps two decimals, the new table six
    return { ...row, old: Number(row.old), now: Number(row.now) };
  };
  /** For statements that touch every tenant's rows: both tables locked, everything checked inside and rolled back. */
  const rolledBack = async (fn: (tx: Prisma.TransactionClient) => Promise<void>) => {
    const undo = new Error("rolled back");
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("LOCK TABLE tenant_connectors, tenant_connector_spend IN SHARE ROW EXCLUSIVE MODE");
      await fn(tx);
      throw undo;
    }, { timeout: 30_000 }).catch(err => { if (err !== undo) throw err; });
  };
  const read = async () => store.connectorSpentUsd(await store.readConnectorSpend(tenantId, [installId]), installId);

  it("C1 the migration's copy gives every install its old amount, also zero", async () => {
    await db.tenantConnector.update({ where: { id: installId }, data: { spendUsd: 3.21 } });
    const second = await install("second");
    const copy = /INSERT INTO tenant_connector_spend \(installation_id, tenant_id, spend_usd\)\s+SELECT[^;]+/
      .exec(sql("prisma/migrations/20261222110200_tenant_connector_spend/migration.sql"))![0];
    await rolledBack(async tx => {
      // as before the migration: installs with their amounts and no spend rows (only the schema owner can remove them)
      await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
      await tx.$executeRawUnsafe("DELETE FROM tenant_connector_spend");
      await tx.$executeRawUnsafe("SET LOCAL session_replication_role = origin");
      await tx.$executeRawUnsafe(copy);
      const [{ wrong }] = await tx.$queryRaw<{ wrong: number }[]>`
        SELECT count(*)::int AS wrong FROM tenant_connectors i LEFT JOIN tenant_connector_spend s ON s.installation_id = i.id
        WHERE s.spend_usd IS DISTINCT FROM i.spend_usd OR s.tenant_id IS DISTINCT FROM i.tenant_id`;
      expect(wrong).toBe(0);
      const spend = await store.readConnectorSpend(tenantId, [installId, second], tx);
      expect([installId, second].map(id => store.connectorSpentUsd(spend, id))).toEqual([3.21, 0]);
    });
  });

  it.each(["false", "true"])("C2/C3 table writer %s: every call counts once, in a worker too, and the cap stops the next one", async (flag) => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", flag);
    const before = await amounts();
    for (const [i, as] of [asWorker, asTenant, asWorker, asTenant].entries()) {
      expect((await as(call)).error).toBeUndefined();
      const spent = 1.25 * (i + 1);
      expect(await amounts()).toMatchObject({ now: spent, old: flag === "true" ? 0 : spent });
      expect(await as(read)).toBe(spent);
    }
    expect((await amounts()).version === before.version).toBe(flag === "true");
    for (const as of [asWorker, asTenant]) expect((await as(call)).error).toMatch(/spend cap/);
    expect(wire).toHaveBeenCalledTimes(4);
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    for (const as of [asWorker, asTenant]) expect(await as(listed)).toEqual([]);
    await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: 6 } });
    for (const as of [asWorker, asTenant]) expect(await as(listed)).toHaveLength(1);
  });

  it.each(["false", "true"])("C3 table writer %s: an unpriced install that reports a cost is capped at its real total", async (flag) => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", flag);
    await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: null } });
    expect((await asWorker(call)).error).toBeUndefined();
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    // spent without a cap: neither offered nor called
    expect((await asWorker(call)).error).toMatch(/without a spend cap/);
    expect(await asWorker(listed)).toEqual([]);
    const fresh = await install("fresh");
    // another call's cost arrives while this one is on the wire: the cap is the total, not this call's cost
    wire.mockImplementationOnce(async () => {
      await store.addConnectorSpend(tenantId, fresh, 0.5);
      return { content: [], meta: { costUsd: 1.25 } };
    });
    await asWorker(() => tools.executeMcpTool(tenantId, slug, "read", {}, undefined, fresh));
    expect(Number((await db.tenantConnector.findUniqueOrThrow({ where: { id: fresh } })).spendCapUsd)).toBe(1.75);
  });

  it("C4 old and new writers side by side lose nothing and count nothing twice", async () => {
    const add = (flag: string) => {
      vi.stubEnv("CONNECTOR_SPEND_TABLE", flag); // read when the write starts
      return asWorker(() => store.addConnectorSpend(tenantId, installId, 0.25));
    };
    await Promise.all(Array.from({ length: 20 }, (_, i) => add(String(i % 2 === 0))));
    expect(await amounts()).toMatchObject({ old: 2.5, now: 5 });
    // turning the writer off again is safe: the readers stay on the total
    await add("false");
    expect(await amounts()).toMatchObject({ old: 2.75, now: 5.25 });
    expect(await asWorker(read)).toBe(5.25);
  });

  it("C5 the way back copies the amount over once, however often it runs", async () => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "true");
    await asWorker(() => store.addConnectorSpend(tenantId, installId, 2.004));
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "false");
    await asWorker(() => store.addConnectorSpend(tenantId, installId, 0.5));
    expect(await amounts()).toMatchObject({ old: 0.5, now: 2.504 });
    const statements = sql("scripts/connector-spend-copy-back.sql").split(";").map(s => s.trim()).filter(s => s && s !== "BEGIN" && s !== "COMMIT");
    expect(statements).toHaveLength(6);
    const check = statements.pop()!;
    await rolledBack(async tx => {
      const different = async () => (await tx.$queryRawUnsafe<{ different: bigint }[]>(check))[0].different;
      expect(await different()).toBeGreaterThan(0n);
      for (let i = 0; i < 2; i++) {
        for (const s of statements) await tx.$executeRawUnsafe(s);
        expect(await amounts(tx)).toMatchObject({ old: 2.5, now: 2.5 });
        expect(await different()).toBe(0n);
      }
      // the old release goes on from there
      await tx.tenantConnector.update({ where: { id: installId }, data: { spendUsd: { increment: 1 } } });
      expect(await amounts(tx)).toMatchObject({ old: 3.5, now: 3.5 });
    });
  });

  it("C6 a row that cannot be seen reads as cap reached; another tenant neither reads nor raises it", async () => {
    const { tenantId: stranger } = await seedTenant(db, "ent06d-other");
    tenants.push(stranger);
    const theirs = await store.readConnectorSpend(stranger, [installId]);
    expect(store.connectorSpentUsd(theirs, installId)).toBe(Number.POSITIVE_INFINITY);
    for (const flag of ["false", "true"]) {
      vi.stubEnv("CONNECTOR_SPEND_TABLE", flag);
      await expect(store.addConnectorSpend(stranger, installId, 1)).rejects.toThrow();
    }
    expect(await amounts()).toMatchObject({ old: 0, now: 0 });
  });

  it.skipIf(!process.env.TEST_RUNTIME_DATABASE_URL)("C6 the table's policy itself hides the row, also from a query that names no tenant", async () => {
    const { prisma } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { tenantId: stranger } = await seedTenant(db, "ent06d-rls");
    tenants.push(stranger);
    const byId = async () => (await prisma.tenantConnectorSpend.findMany({ where: { installationId: installId } })).length;
    expect(await asWorker(byId)).toBe(0);
    expect(await runWithTenant(stranger, byId)).toBe(0);
    expect(await asTenant(byId)).toBe(1);
    const raise = () => prisma.tenantConnectorSpend.updateMany({ where: { installationId: installId }, data: { spendUsd: 0 } });
    expect((await runWithTenant(stranger, async () => await raise())).count).toBe(0);
  });

  // ENT-06 e: what a call may cost is what is left of the cap
  const reserveRow = (id: string, over: object = {}) => db.activityLog.create({ data: { id, tenantId, actor: "system", action: "tool.spend",
    resource: "run", resourceId: "r", details: { installationId: installId, estimatedMicros: 1 }, ...over } });
  const refusal = (micros: number) => asTenant(async () => (await import("../../lib/db")).tenantTx(tx =>
    store.installRefusal(tx, { tenantId, installationId: installId, estimateMicros: micros })));

  it.each(["false", "true"])("C7 table writer %s: one open paid call per install, at exactly the amount that is left", async (flag) => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", flag);
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    const [tool] = await asTenant(listed);
    expect(tool.meta!.estimateCostUsd!({})).toBe(4);
    expect(await refusal(4_000_000)).toBeNull();
    await asWorker(() => store.addConnectorSpend(tenantId, installId, 1.1));
    // the card of 4 is out of date: 2.90 is left
    expect(await refusal(4_000_000)).toMatch(/amount left for this connector changed/);
    expect(await tool.meta!.connector!.refresh()).toBeNull();
    expect(tool.meta!.estimateCostUsd!({})).toBe(2.9);
    expect(await refusal(2_900_000)).toBeNull();
    // a call is still running, then it has its result
    const first = randomUUID();
    await reserveRow(first);
    expect(await refusal(2_900_000)).toMatch(/still running/);
    await db.activityLog.create({ data: { tenantId, actor: "system", action: "tool.spend.result", resource: "run", resourceId: "r", details: { spendId: first } } });
    expect(await refusal(2_900_000)).toBeNull();
    // neither another install's call nor one whose result was lost long ago holds this one back
    await reserveRow(randomUUID(), { details: { installationId: "another", estimatedMicros: 1 } });
    await reserveRow(randomUUID(), { createdAt: new Date(Date.now() - store.CONNECTOR_CALL_OPEN_MS - 60_000) });
    expect(await refusal(2_900_000)).toBeNull();
    await asWorker(() => store.addConnectorSpend(tenantId, installId, 2.9));
    expect(await refusal(0)).toMatch(/spend cap of this connector is reached/);
    expect(await tool.meta!.connector!.refresh()).toMatch(/spend cap of this connector is reached/);
    await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: null } });
    expect(await tool.meta!.connector!.refresh()).toMatch(/no longer has a spend cap/);
  });

  // six decimals in the table: with two, each of these costs was rounded to 0 and the cap was never reached
  it("C8 costs below one cent add up and reach the cap", async () => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "true");
    wire.mockResolvedValue({ content: [], meta: { costUsd: 0.004 } });
    await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: 0.01 } });
    for (const [as, now] of [[asWorker, 0.004], [asTenant, 0.008], [asWorker, 0.012]] as const) {
      expect((await as(call)).error).toBeUndefined();
      expect(await amounts()).toMatchObject({ old: 0, now });
      expect(await as(read)).toBe(now);
    }
    for (const as of [asWorker, asTenant]) expect((await as(call)).error).toMatch(/spend cap/);
    expect(wire).toHaveBeenCalledTimes(3);
  });

  // the cap column has whole cents: the cap is rounded down, never above what was spent
  it.each([[0.004, 0], [1.006, 1]])("C8 an unpriced install that reports %d is capped at %d and neither offered nor called again", async (costUsd, cap) => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "true");
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    wire.mockResolvedValue({ content: [], meta: { costUsd } });
    await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: null } });
    expect((await asWorker(call)).error).toBeUndefined();
    expect(await amounts()).toMatchObject({ old: 0, now: costUsd });
    const stored = (await db.tenantConnector.findUniqueOrThrow({ where: { id: installId } })).spendCapUsd;
    expect(stored).not.toBeNull();
    expect(Number(stored)).toBe(cap);
    for (const as of [asWorker, asTenant]) {
      expect(await as(listed)).toEqual([]);
      expect((await as(call)).error).toMatch(/spend cap/);
    }
    // the cap holds also when the parity switch is turned off later
    vi.stubEnv("MCP_SPEND_PARITY", "false");
    for (const as of [asWorker, asTenant]) expect((await as(call)).error).toMatch(/has hit its per-tenant spend cap/);
    expect(wire).toHaveBeenCalledTimes(1);
  });
});
