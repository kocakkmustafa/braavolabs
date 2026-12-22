/**
 * ENT-06 d (BRA-489): the running cost of a connector install lives in `tenant_connector_spend`. Real Postgres with the real
 * triggers and policies, a fake MCP transport. Runs as the schema owner and as aicos_app.
 *
 *   C1  the migration's own copy gives every install the amount the old column has, also zero
 *   C2  writer OFF: old column and new table agree after each call, in a queue worker too; the cap holds
 *   C3  writer ON: the new table only, the install row is not touched; the cap holds
 *   C4  old and new writers side by side lose nothing and count nothing twice
 *   C5  the way back copies the amount over once, however often it runs
 *   C6  a row that cannot be seen reads as "cap reached", never as nothing spent
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: wire }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

const sql = (path: string) => readFileSync(new URL("../../../../db/" + path, import.meta.url), "utf8").replace(/^\s*--.*$/gm, "");
const SERVER = "https://mcp.ent06d.example.test";

describe.skipIf(!hasTestDb)("ENT-06 d connector spend table", () => {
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
  const amounts = async () => {
    const [row] = await db.$queryRaw<{ old: string; now: string; version: string }[]>`
      SELECT i.spend_usd::text AS old, s.spend_usd::text AS now, i.xmin::text AS version
      FROM tenant_connectors i JOIN tenant_connector_spend s ON s.installation_id = i.id WHERE i.id = ${installId}`;
    return row;
  };
  const read = async () => store.connectorSpentUsd(await store.readConnectorSpend(tenantId, [installId]), installId);

  it("C1 the migration's copy gives every install its old amount, also zero", async () => {
    await db.tenantConnector.update({ where: { id: installId }, data: { spendUsd: 3.21 } });
    const second = await install("second");
    const copy = /INSERT INTO tenant_connector_spend \(installation_id, tenant_id, spend_usd\)\s+SELECT[^;]+/
      .exec(sql("prisma/migrations/20261222110200_tenant_connector_spend/migration.sql"))![0];
    await db.$transaction(async tx => {
      // as before the migration: installs with their amounts and no spend rows (only the schema owner can remove them)
      await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
      await tx.$executeRawUnsafe("DELETE FROM tenant_connector_spend");
      await tx.$executeRawUnsafe("SET LOCAL session_replication_role = origin");
      await tx.$executeRawUnsafe(copy);
      const [{ wrong }] = await tx.$queryRaw<{ wrong: number }[]>`
        SELECT count(*)::int AS wrong FROM tenant_connectors i LEFT JOIN tenant_connector_spend s ON s.installation_id = i.id
        WHERE s.spend_usd IS DISTINCT FROM i.spend_usd OR s.tenant_id IS DISTINCT FROM i.tenant_id`;
      expect(wrong).toBe(0);
    });
    const spend = await store.readConnectorSpend(tenantId, [installId, second]);
    expect([installId, second].map(id => store.connectorSpentUsd(spend, id))).toEqual([3.21, 0]);
  });

  it.each(["false", "true"])("C2/C3 table writer %s: every call counts once, in a worker too, and the cap stops the next one", async (flag) => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", flag);
    const before = await amounts();
    for (const [i, as] of [asWorker, asTenant, asWorker, asTenant].entries()) {
      expect((await as(call)).error).toBeUndefined();
      const spent = (1.25 * (i + 1)).toFixed(2);
      expect(await amounts()).toMatchObject({ now: spent, old: flag === "true" ? "0.00" : spent });
      expect(await as(read)).toBe(Number(spent));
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
    expect(await amounts()).toMatchObject({ old: "2.50", now: "5.00" });
    // turning the writer off again is safe: the readers stay on the total
    await add("false");
    expect(await amounts()).toMatchObject({ old: "2.75", now: "5.25" });
    expect(await asWorker(read)).toBe(5.25);
  });

  it("C5 the way back copies the amount over once, however often it runs", async () => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "true");
    await asWorker(() => store.addConnectorSpend(tenantId, installId, 2));
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "false");
    await asWorker(() => store.addConnectorSpend(tenantId, installId, 0.5));
    expect(await amounts()).toMatchObject({ old: "0.50", now: "2.50" });
    const statements = sql("scripts/connector-spend-copy-back.sql").split(";").map(s => s.trim()).filter(s => s && s !== "BEGIN" && s !== "COMMIT");
    expect(statements).toHaveLength(4);
    for (let i = 0; i < 2; i++) {
      await db.$transaction(async tx => { for (const s of statements) await tx.$executeRawUnsafe(s); });
      expect(await amounts()).toMatchObject({ old: "2.50", now: "2.50" });
    }
    // the old release goes on from there
    await db.tenantConnector.update({ where: { id: installId }, data: { spendUsd: { increment: 1 } } });
    expect(await amounts()).toMatchObject({ old: "3.50", now: "3.50" });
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
    expect(await amounts()).toMatchObject({ old: "0.00", now: "0.00" });
  });
});
