import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * RLS Phase 2: lib/db.ts binds `app.system_scope` on the same connection for
 * explicitly system-scoped paths, but only when RLS_BIND_SYSTEM_SCOPE is on, and
 * never for an unmarked path. Pure unit test: `@prisma/client` and the env are
 * mocked; the policy side is proven by the pgTAP suite (packages/db/tests/rls)
 * against a real Postgres.
 */

const h = vi.hoisted(() => ({
  env: {
    DB_TX_TIMEOUT_MS: 30_000,
    DB_TX_MAXWAIT_MS: 15_000,
    NODE_ENV: "test",
    TENANT_CONTEXT_FAIL_CLOSED: true,
    RLS_BIND_SYSTEM_SCOPE: false,
  },
  txSpy: vi.fn(),
  // Every tagged-template $executeRaw: the SQL text with `${}` holes joined by "?".
  rawSql: [] as string[],
  delegateFindMany: vi.fn(),
  delegateUpsert: vi.fn(),
  hook: undefined as undefined | ((a: any) => Promise<unknown>),
}));

vi.mock("../../config/env", () => ({ env: h.env }));

vi.mock("@prisma/client", () => {
  const fakeTx = {
    $executeRaw: (strings: TemplateStringsArray) => {
      h.rawSql.push(strings.join("?"));
      return Promise.resolve(0);
    },
    company: { findMany: h.delegateFindMany },
    userAIConfig: { upsert: h.delegateUpsert },
  };
  class PrismaClient {
    $transaction = (...args: unknown[]) => {
      h.txSpy(...args);
      return Promise.resolve((args[0] as (tx: unknown) => unknown)(fakeTx));
    };
    $extends(ext: any) {
      h.hook = ext.query.$allModels.$allOperations;
      return this;
    }
  }
  return { PrismaClient, Prisma: {} };
});

import { tenantTx } from "../db";
import { runWithTenant, runWithoutTenant } from "../tenant-context";

const rawQuery = vi.fn();
const op = () => h.hook!({ model: "Company", operation: "findMany", args: { where: {} }, query: rawQuery });
const sqlSeen = () => h.rawSql.join(" | ");

describe("RLS system-scope binding", () => {
  beforeEach(() => {
    h.txSpy.mockClear();
    h.rawSql.length = 0;
    h.delegateFindMany.mockReset().mockResolvedValue(["row"]);
    h.delegateUpsert.mockReset().mockResolvedValue("upserted");
    rawQuery.mockReset().mockResolvedValue(["raw"]);
    h.env.RLS_BIND_SYSTEM_SCOPE = false;
    h.env.TENANT_CONTEXT_FAIL_CLOSED = true;
  });

  it("flag off: a system-scoped op passes straight through (no transaction, no GUC), today's behaviour", async () => {
    const out = await runWithoutTenant("test:worker", op);
    expect(out).toEqual(["raw"]);
    expect(rawQuery).toHaveBeenCalledWith({ where: {} });
    expect(h.txSpy).not.toHaveBeenCalled();
    expect(h.rawSql).toHaveLength(0);
  });

  it("flag on: a system-scoped op sets app.system_scope on the transaction connection and re-dispatches there", async () => {
    h.env.RLS_BIND_SYSTEM_SCOPE = true;
    const out = await runWithoutTenant("test:worker", op);
    expect(out).toEqual(["row"]);
    expect(h.txSpy).toHaveBeenCalledTimes(1);
    // exactly the transaction-local form: value 'on', third argument true
    expect(h.rawSql).toEqual(["SELECT set_config('app.system_scope', 'on', true)"]);
    expect(h.delegateFindMany).toHaveBeenCalledWith({ where: {} });
    expect(rawQuery).not.toHaveBeenCalled(); // never the pooled connection
  });

  it("flag on: a PascalCase model with a double capital (UserAIConfig) and a non-read operation re-dispatch on the right delegate", async () => {
    h.env.RLS_BIND_SYSTEM_SCOPE = true;
    const out = await runWithoutTenant("test:worker", () =>
      h.hook!({ model: "UserAIConfig", operation: "upsert", args: { where: { id: "x" } }, query: rawQuery }));
    expect(out).toBe("upserted");
    expect(h.delegateUpsert).toHaveBeenCalledWith({ where: { id: "x" } });
    expect(rawQuery).not.toHaveBeenCalled();
  });

  it("flag on: a tenant op still binds only app.tenant_id, never system scope", async () => {
    h.env.RLS_BIND_SYSTEM_SCOPE = true;
    await runWithTenant("tenant-a", op);
    expect(sqlSeen()).toContain("app.tenant_id");
    expect(sqlSeen()).not.toContain("app.system_scope");
  });

  it("flag on: an UNMARKED path never gets system scope (fail-closed rule disabled → plain passthrough)", async () => {
    h.env.RLS_BIND_SYSTEM_SCOPE = true;
    h.env.TENANT_CONTEXT_FAIL_CLOSED = false;
    const out = await op();
    expect(out).toEqual(["raw"]);
    expect(h.txSpy).not.toHaveBeenCalled();
    expect(h.rawSql).toHaveLength(0);
  });

  it("flag on: an UNMARKED path still throws when TENANT_CONTEXT_FAIL_CLOSED is on", async () => {
    h.env.RLS_BIND_SYSTEM_SCOPE = true;
    await expect(op()).rejects.toThrow(/no tenant context/);
    expect(h.rawSql).toHaveLength(0);
  });

  it("tenantTx: system path sets app.system_scope only with the flag on", async () => {
    await runWithoutTenant("test:cron", () => tenantTx(async () => "ok"));
    expect(h.rawSql).toHaveLength(0);

    h.env.RLS_BIND_SYSTEM_SCOPE = true;
    await runWithoutTenant("test:cron", () => tenantTx(async () => "ok"));
    expect(h.rawSql).toEqual(["SELECT set_config('app.system_scope', 'on', true)"]);
  });

  it("tenantTx: tenant path binds app.tenant_id and not system scope, flag on or off", async () => {
    for (const flag of [false, true]) {
      h.rawSql.length = 0;
      h.env.RLS_BIND_SYSTEM_SCOPE = flag;
      await runWithTenant("tenant-a", () => tenantTx(async () => "ok"));
      expect(sqlSeen()).toContain("app.tenant_id");
      expect(sqlSeen()).not.toContain("app.system_scope");
    }
  });
});
