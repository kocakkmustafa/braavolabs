/**
 * BR-P0-004 slice 4 — two-way adversarial cross-tenant matrix.
 *
 * The roadmap requires proving zero leakage in BOTH directions across CRUD,
 * search, run, audit and billing routes. The RLS-STAGE2 runbook asserts the
 * app-layer `where tenantId` is already "airtight"; this is the test that
 * refuses to take that on faith.
 *
 * It runs against a REAL Postgres with the real schema, the real routers and
 * real HS256 tokens for two tenants — not mocks. With a superuser connection
 * (the e2e CI job, `db push`) RLS is a NO-OP and the application layer is the
 * only isolation boundary, so it is the layer that has to be proven. The
 * BRA-174 CI step re-runs the same matrix on the migrated schema as the
 * restricted role `aicos_app` (XTENANT_SEED_DATABASE_URL seeds as the owner),
 * where the row-level security policies apply as well.
 *
 * Skips itself when no probe database is configured, so the normal unit suite
 * is unaffected.
 *
 * HOW TO RUN:
 *
 *   createdb aicos_xtenant
 *   psql -d aicos_xtenant -c 'CREATE EXTENSION IF NOT EXISTS vector;'
 *   DATABASE_URL=postgresql://$USER@localhost:5432/aicos_xtenant \
 *     pnpm --filter @ai-company-os/db exec prisma db push --skip-generate
 *   XTENANT_DATABASE_URL=postgresql://$USER@localhost:5432/aicos_xtenant \
 *     pnpm --filter @ai-company-os/api test:xtenant
 *   dropdb aicos_xtenant
 *
 * Use a THROWAWAY database. The suite writes tenants, users, companies,
 * pipelines, runs and activity rows, and does not clean up after itself —
 * pointing it at a real database would pollute it.
 *
 * The suite is only meaningful if it can FAIL. Verified by mutation: removing
 * `tenantId` from the `where` in companyRouter GET /:id turns exactly the two
 * READ cases red, in both directions. The CONTROL case at the end guards the
 * other way — it asserts each tenant CAN reach its own company, so a green run
 * can never mean "every request happened to fail for an unrelated reason".
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROBE_URL = process.env.XTENANT_DATABASE_URL;
const d = PROBE_URL ? describe : describe.skip;

/**
 * The gate needs a gate.
 *
 * `describe.skip` is right for a laptop — nobody should need a database to run
 * `pnpm test`. But vitest exits 0 when everything skips, so a CI step that runs
 * this suite is GREEN whether the matrix executed or not. That is exactly how
 * these 15 tests sat skipped in every CI run while appearing to pass. One typo
 * in the env var name, or one change to the service container, and the silence
 * returns with no signal.
 *
 * This test is deliberately NOT inside the skipped describe.
 */
it("the isolation matrix must actually run in the dedicated CI gate", () => {
  if (process.env.REQUIRE_XTENANT_MATRIX === "1") {
    expect(
      PROBE_URL,
      "XTENANT_DATABASE_URL is unset in the dedicated CI gate — the cross-tenant matrix would silently skip",
    ).toBeTruthy();
  }
  // BRA-174: in the restricted-role step the rows are seeded by the schema owner while the routers
  // run as aicos_app. A typo in XTENANT_SEED_DATABASE_URL would silently seed as aicos_app instead.
  if (process.env.REQUIRE_XTENANT_SEED_OWNER === "1") {
    const seed = process.env.XTENANT_SEED_DATABASE_URL;
    expect(seed, "XTENANT_SEED_DATABASE_URL is unset in the restricted-role gate").toBeTruthy();
    expect(seed, "seed URL must be the owner, not the runtime role").not.toBe(PROBE_URL);
    // The routers under test must really connect as the restricted role: a mistyped user name would
    // otherwise run the matrix as the owner and still be green.
    expect(new URL(PROBE_URL ?? "postgresql://missing@localhost/x").username, "XTENANT_DATABASE_URL must use the aicos_app role").toBe("aicos_app");
  }
});

it("keeps the Stage 2 handoff fail-closed, explicit and unapplied", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
  const compose = readFileSync(resolve(repoRoot, "ENV/compose.prod.yaml"), "utf8");
  const runbook = readFileSync(
    resolve(repoRoot, "docs/security/tenant-rls-stage2-runbook.md"),
    "utf8",
  );

  expect(compose).toMatch(/TENANT_CONTEXT_FAIL_CLOSED:\s*\$\{TENANT_CONTEXT_FAIL_CLOSED:-true\}/);
  expect(compose).toMatch(/DATABASE_URL:\s*\$\{RUNTIME_DATABASE_URL:-postgresql:\/\/aicos:/);
  expect(runbook).toMatch(/MANUAL-BRAAVO-SECURITY-ROOTS/);
  expect(runbook).toMatch(/rolsuper\s*=\s*false/i);
  expect(runbook).toMatch(/rolbypassrls\s*=\s*false/i);
  expect(runbook).toMatch(/pg_get_userbyid\(n\.nspowner\)\s+AS\s+schema_owner/i);
  expect(runbook).toMatch(
    /has_schema_privilege\(\s*'aicos_app'\s*,\s*'public'\s*,\s*'CREATE'\s*\)\s+AS\s+aicos_app_can_create/i,
  );
  expect(runbook).toMatch(/aicos_app_can_create\s*=\s*false/i);
  expect(runbook).toContain("REVOKE CREATE ON SCHEMA public FROM PUBLIC;");
  expect(runbook).toContain("REVOKE CREATE ON SCHEMA public FROM aicos_app;");
  expect(runbook).toMatch(/recorded privilege snapshot/i);
  expect(runbook).toMatch(/do not.*blind.*GRANT CREATE/is);
  expect(runbook).toMatch(/TENANT_CONTEXT_FAIL_CLOSED=true/);
  expect(runbook).toMatch(/rollback/i);
  expect(runbook).toMatch(/must not be treated\s+as production proof/i);
});

const SECRET = "xtenant-probe-secret-at-least-32-chars-long";
process.env.DATABASE_URL = PROBE_URL ?? "";
process.env.JWT_SECRET = SECRET;
process.env.ENCRYPTION_KEY = "0".repeat(32);
process.env.NODE_ENV = "test";

interface Seed {
  tenantId: string;
  userId: string;
  companyId: string;
  runId: string;
  contactId: string;
  token: string;
}

d("cross-tenant isolation (real Postgres, real routers)", () => {
  let server: http.Server;
  let baseUrl: string;
  let db: PrismaClient;
  let A: Seed;
  let B: Seed;

  async function seedTenant(label: string): Promise<Seed> {
    const tenantId = randomUUID();
    const plan = label === "alpha" ? "INDIVIDUAL" : "TEAM";
    await db.tenant.create({
      data: { id: tenantId, name: `T-${label}`, slug: `t-${label}-${tenantId.slice(0, 8)}`, plan },
    });
    const user = await db.user.create({
      data: {
        id: randomUUID(), tenantId, email: `${label}-${tenantId.slice(0, 8)}@probe.test`,
        passwordHash: "x", name: `U-${label}`, role: "OWNER",
      },
    });
    const company = await db.company.create({
      data: { id: randomUUID(), tenantId, name: `Co-${label}`, slug: `co-${label}-${tenantId.slice(0, 8)}`, status: "ACTIVE" },
    });
    await db.companyMember.create({
      data: { tenantId, companyId: company.id, userId: user.id, role: "OWNER" },
    });
    const pipeline = await db.pipeline.create({
      data: { id: randomUUID(), companyId: company.id, name: `P-${label}`, trigger: "MANUAL", steps: [] as any },
    });
    const run = await db.run.create({
      data: { id: randomUUID(), pipelineId: pipeline.id, status: "COMPLETED" },
    });
    const contact = await db.contact.create({
      data: {
        id: randomUUID(),
        companyId: company.id,
        email: `secret-${label}@probe.test`,
        name: `secret-contact-${label}`,
      },
    });
    // ActivityLog has no companyId — it is tenant-scoped with a free-form
    // resource/resourceId pair (see schema.prisma).
    await db.activityLog.create({
      data: {
        id: randomUUID(), tenantId, actor: `actor-${label}`,
        action: `secret-action-${label}`, resource: "company", resourceId: company.id,
      },
    });
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    await db.usageMeter.create({
      data: {
        tenantId,
        metric: `own-meter-${label}`,
        value: label === "alpha" ? 11 : 22,
        periodStart,
        periodEnd,
      },
    });

    return {
      tenantId, userId: user.id, companyId: company.id, runId: run.id,
      contactId: contact.id,
      token: jwt.sign({ userId: user.id, tenantId, role: "OWNER" }, SECRET, { expiresIn: "1h" }),
    };
  }

  beforeAll(async () => {
    // BRA-174: XTENANT_SEED_DATABASE_URL (schema owner) seeds the rows while the routers under
    // test run on XTENANT_DATABASE_URL (the restricted role `aicos_app` in the CI step that
    // proves the role switch). Unset: one connection for both, as before.
    db = new PrismaClient({ datasources: { db: { url: process.env.XTENANT_SEED_DATABASE_URL ?? PROBE_URL! } } });
    await db.$connect();
    A = await seedTenant("alpha");
    B = await seedTenant("bravo");

    const { companyRouter } = await import("../../modules/company/router");
    const { runRouter } = await import("../../modules/run/router");
    const { dashboardRouter } = await import("../../modules/dashboard/router");
    const { billingRouter } = await import("../../modules/billing/router");
    const { crmRouter } = await import("../../modules/crm/router");

    const app = express();
    app.use(express.json());
    const api = express.Router();
    api.use("/companies", companyRouter);
    api.use("/runs", runRouter);
    api.use("/dashboard", dashboardRouter);
    api.use("/billing", billingRouter);
    api.use("/crm", crmRouter);
    api.use("/external-connections", (await import("../../modules/external/router")).externalRouter);
    api.use("/pipelines", (await import("../../modules/pipeline/router")).pipelineRouter);
    api.use("/export", (await import("../../modules/export/router")).exportRouter);
    api.use("/integrations", (await import("../../modules/integration/router")).integrationRouter);
    app.use("/api/v1", api);
    app.use((err: any, _q: any, res: any, _n: any) =>
      res.status(err?.statusCode ?? err?.status ?? 500).json({ error: err?.message ?? "error" }));

    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (db) await db.$disconnect();
  });

  async function req(method: string, path: string, token: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  }

  it("rechecks a stale admin token across company, CRM, integration and connection boundaries", async () => {
    const { tenantId, companyId } = A;
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: userId + "@probe.test", role: "ADMIN" } });
    const token = jwt.sign({ userId, tenantId, role: "ADMIN" }, SECRET, { expiresIn: "1h" });
    const members = "/api/v1/companies/" + companyId + "/members";
    const paths = [members, "/api/v1/runs/" + A.runId, "/api/v1/runs/" + A.runId + "/chat", "/api/v1/crm/contacts?companyId=" + companyId, "/api/v1/integrations/" + companyId,
      "/api/v1/pipelines?companyId=" + companyId, "/api/v1/export/" + companyId + "/claude-md"];
    const connection = await db.externalConnection.create({ data: {
      tenantId, companyId, platform: "GENERIC", label: "fixture", encryptedCredentials: "fixture",
      baseUrl: "https://fixture.invalid", enabled: false,
    } });
    const list = "/api/v1/external-connections";
    const check = async (allowed: boolean) => {
      for (const path of paths) expect((await req("GET", path, token)).status, path).toBe(allowed ? 200 : 404);
      const feed = await req("GET", "/api/v1/dashboard/activity?includeReads=1", token);
      expect(feed.status).toBe(200);
      expect(feed.text.includes(companyId)).toBe(allowed);
      const result = await req("GET", list, token);
      expect(result.status).toBe(200);
      expect(result.text.includes(connection.id)).toBe(allowed);
      expect((await req("GET", list + "/" + connection.id + "/runs", token)).status).toBe(allowed ? 200 : 404);
    };
    try {
      const second = await db.company.create({ data: { tenantId, name: "Other team", slug: "other-" + userId } });
      await db.companyMember.create({ data: { tenantId, companyId: second.id, userId, role: "OWNER" } });
      await check(false);
      expect((await req("GET", "/api/v1/companies/" + second.id + "/members", token)).status).toBe(200);
      expect((await req("POST", list, token, { companyId, platform: "GENERIC", label: "Denied",
        baseUrl: "https://fixture.invalid", apiKey: "test-value" })).status).toBe(404);
      await db.company.delete({ where: { id: second.id } });
      expect((await req("POST", members, A.token, { userId })).status).toBe(201);
      await check(true);
      expect((await req("POST", members, token, { userId: B.userId })).status).toBe(404);
      const self = members + "/" + userId;
      expect((await req("PATCH", self, token, { role: "OWNER" })).status).toBe(200);
      await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
      expect((await req("PATCH", self, token, { role: "MEMBER" })).status).toBe(403);
      expect((await req("DELETE", list + "/" + connection.id, token)).status).toBe(403);
      await check(true);
      expect((await req("DELETE", self, A.token)).status).toBe(200);
      await check(false);
      expect((await req("GET", members, A.token)).status).toBe(200);
    } finally {
      await db.externalConnection.deleteMany({ where: { id: connection.id } });
      await db.user.delete({ where: { id: userId } });
    }
  });

  /** A response must never contain the other tenant's identifiers or secrets. */
  function assertNoLeak(text: string, victim: Seed, label: string) {
    for (const [what, needle] of [
      ["tenantId", victim.tenantId],
      ["companyId", victim.companyId],
      ["runId", victim.runId],
      ["contactId", victim.contactId],
      ["userId", victim.userId],
    ] as const) {
      expect(text.includes(needle), `${label}: response leaked the other tenant's ${what}`).toBe(false);
    }
  }

  type BillingMeterSnapshot = { metric: string; value: number };

  function canonicalBillingMeters(value: unknown, label: string): BillingMeterSnapshot[] {
    expect(Array.isArray(value), `${label}: meters must be an array`).toBe(true);
    return (value as unknown[])
      .map((meter, index) => {
        expect(meter, `${label}: meter ${index} must be an object`).toBeTypeOf("object");
        const candidate = meter as Partial<BillingMeterSnapshot>;
        expect(candidate.metric, `${label}: meter ${index} metric`).toBeTypeOf("string");
        expect(candidate.value, `${label}: meter ${index} value`).toBeTypeOf("number");
        return { metric: candidate.metric!, value: candidate.value! };
      })
      .sort((left, right) => left.metric.localeCompare(right.metric) || left.value - right.value);
  }

  function assertExactOwnBillingMeters(
    value: unknown,
    own: BillingMeterSnapshot,
    victim: BillingMeterSnapshot,
    label: string,
  ) {
    const actual = canonicalBillingMeters(value, label);
    const expected = [own].sort(
      (left, right) => left.metric.localeCompare(right.metric) || left.value - right.value,
    );
    expect(actual, `${label}: extra, duplicate or victim meters are forbidden`).toEqual(expected);
    expect(
      actual.some((meter) => meter.metric === victim.metric && meter.value === victim.value),
      `${label}: victim meter marker ${victim.metric}/${victim.value} leaked`,
    ).toBe(false);
  }

  // ── Positive controls run first: a broken/empty/404 endpoint must fail ────
  it("CONTROL: each tenant can reach its OWN company", async () => {
    const a = await req("GET", `/api/v1/companies/${A.companyId}`, A.token);
    const b = await req("GET", `/api/v1/companies/${B.companyId}`, B.token);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.text).toContain(A.companyId);
    expect(b.text).toContain(B.companyId);
  });

  it.each([
    ["A", () => A, "alpha"],
    ["B", () => B, "bravo"],
  ])("CONTROL: %s can PATCH and DELETE its own disposable company", async (_dir, tenant, label) => {
    const me = tenant();
    const disposable = await db.company.create({
      data: {
        id: randomUUID(),
        tenantId: me.tenantId,
        name: `Disposable-${label}`,
        slug: `disposable-${label}-${randomUUID().slice(0, 8)}`,
        status: "ACTIVE",
      },
    });

    await db.companyMember.create({
      data: { tenantId: me.tenantId, companyId: disposable.id, userId: me.userId, role: "OWNER" },
    });
    const patchedName = `Disposable-${label}-patched`;
    const patched = await req(
      "PATCH",
      `/api/v1/companies/${disposable.id}`,
      me.token,
      { name: patchedName },
    );
    expect(patched.status).toBe(200);
    expect((await db.company.findUnique({ where: { id: disposable.id } }))?.name).toBe(patchedName);

    const deleted = await req("DELETE", `/api/v1/companies/${disposable.id}`, me.token);
    expect(deleted.status).toBe(200);
    expect(deleted.json).toMatchObject({ success: true, status: "ARCHIVED" });
    expect((await db.company.findUnique({ where: { id: disposable.id } }))?.status).toBe("ARCHIVED");
  });

  it.each([
    ["A", () => A, "alpha"],
    ["B", () => B, "bravo"],
  ])("CONTROL: %s can search its own CRM corpus", async (_dir, tenant, label) => {
    const me = tenant();
    const r = await req(
      "GET",
      `/api/v1/crm/contacts?companyId=${encodeURIComponent(me.companyId)}&search=${encodeURIComponent(`secret-contact-${label}`)}`,
      me.token,
    );
    expect(r.status).toBe(200);
    expect(r.text).toContain(me.contactId);
  });

  it.each([
    ["A", () => A],
    ["B", () => B],
  ])("CONTROL: %s can read its own run marker", async (_dir, tenant) => {
    const me = tenant();
    const r = await req("GET", `/api/v1/runs/${me.runId}`, me.token);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      id: me.runId,
      pipeline: { company: { id: me.companyId, tenantId: me.tenantId } },
    });
  });

  it.each([
    ["A", () => A, "secret-action-alpha"],
    ["B", () => B, "secret-action-bravo"],
  ])("CONTROL: %s can read its own audit action", async (_dir, tenant, action) => {
    const me = tenant();
    const r = await req("GET", "/api/v1/dashboard/activity", me.token);
    expect(r.status).toBe(200);
    expect(r.json?.logs).toEqual(expect.arrayContaining([expect.objectContaining({ action })]));
  });

  it.each([
    ["A", () => A, "INDIVIDUAL", "own-meter-alpha", 11, "own-meter-bravo", 22],
    ["B", () => B, "TEAM", "own-meter-bravo", 22, "own-meter-alpha", 11],
  ])(
    "CONTROL: %s receives status 200 and its own billing plan/run/meter shape",
    async (_dir, tenant, plan, metric, value, victimMetric, victimValue) => {
      const me = tenant();
      const r = await req("GET", "/api/v1/billing/usage", me.token);
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ plan, live: { runs: 1, toolCalls: 0 } });
      assertExactOwnBillingMeters(
        r.json?.meters,
        { metric, value },
        { metric: victimMetric, value: victimValue },
        `${_dir} own billing`,
      );
    },
  );

  // ── CRUD: read, mutate and delete the OTHER tenant's company ───────────────
  it.each([
    ["A→B", () => A, () => B],
    ["B→A", () => B, () => A],
  ])("%s cannot READ the other tenant's company", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const r = await req("GET", `/api/v1/companies/${them.companyId}`, me.token);
    expect(r.status).not.toBe(200);
    assertNoLeak(r.text, them, "GET /companies/:id");
  });

  it.each([
    ["A→B", () => A, () => B],
    ["B→A", () => B, () => A],
  ])("%s cannot MUTATE the other tenant's company", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const before = await db.company.findUnique({ where: { id: them.companyId } });
    const r = await req("PATCH", `/api/v1/companies/${them.companyId}`, me.token, { name: "PWNED" });
    expect(r.status).not.toBe(200);
    const after = await db.company.findUnique({ where: { id: them.companyId } });
    // The decisive check: the victim's row is byte-identical afterwards.
    expect(after?.name).toBe(before?.name);
    expect(after?.name).not.toBe("PWNED");
  });

  it.each([
    ["A→B", () => A, () => B],
    ["B→A", () => B, () => A],
  ])("%s cannot DELETE the other tenant's company", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const r = await req("DELETE", `/api/v1/companies/${them.companyId}`, me.token);
    expect(r.status).not.toBe(200);
    expect(await db.company.findUnique({ where: { id: them.companyId } })).not.toBeNull();
  });

  // ── LIST: the other tenant must not appear in a collection response ────────
  it.each([
    ["A", () => A, () => B],
    ["B", () => B, () => A],
  ])("%s's company list contains only its own rows", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const r = await req("GET", "/api/v1/companies", me.token);
    expect(r.status).toBe(200);
    expect(r.text).toContain(me.companyId);
    assertNoLeak(r.text, them, "GET /companies");
  });

  // ── SEARCH: both the company boundary and search results stay tenant scoped
  it.each([
    ["A→B", () => A, () => B],
    ["B→A", () => B, () => A],
  ])("%s cannot search the other tenant's CRM corpus", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const victimCompany = await req(
      "GET",
      `/api/v1/crm/contacts?companyId=${encodeURIComponent(them.companyId)}&search=secret`,
      me.token,
    );
    expect(victimCompany.status).toBe(404);
    assertNoLeak(victimCompany.text, them, "GET /crm/contacts victim company");

    const ownCompanyVictimNeedle = await req(
      "GET",
      `/api/v1/crm/contacts?companyId=${encodeURIComponent(me.companyId)}&search=${encodeURIComponent(`secret-contact-${them === B ? "bravo" : "alpha"}`)}`,
      me.token,
    );
    expect(ownCompanyVictimNeedle.status).toBe(200);
    assertNoLeak(ownCompanyVictimNeedle.text, them, "GET /crm/contacts victim search term");
  });

  // ── RUN ───────────────────────────────────────────────────────────────────
  it.each([
    ["A→B", () => A, () => B],
    ["B→A", () => B, () => A],
  ])("%s cannot read the other tenant's run", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const r = await req("GET", `/api/v1/runs/${them.runId}`, me.token);
    expect(r.status).not.toBe(200);
    assertNoLeak(r.text, them, "GET /runs/:id");
  });

  // ── AUDIT / activity ──────────────────────────────────────────────────────
  it.each([
    ["A", () => A, () => B],
    ["B", () => B, () => A],
  ])("%s's activity feed excludes the other tenant", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const r = await req("GET", "/api/v1/dashboard/activity", me.token);
    expect(r.status).toBe(200);
    assertNoLeak(r.text, them, "GET /dashboard/activity");
    const other = them === B ? "secret-action-bravo" : "secret-action-alpha";
    expect(r.text.includes(other), "activity feed leaked the other tenant's action").toBe(false);
  });

  // ── BILLING ───────────────────────────────────────────────────────────────
  it.each([
    ["A", () => A, () => B],
    ["B", () => B, () => A],
  ])("%s's billing usage excludes the other tenant", async (_dir, attacker, victim) => {
    const me = attacker(), them = victim();
    const r = await req(
      "GET",
      `/api/v1/billing/usage?tenantId=${encodeURIComponent(them.tenantId)}`,
      me.token,
    );
    const ownBilling = me === A
      ? { plan: "INDIVIDUAL", metric: "own-meter-alpha", value: 11 }
      : { plan: "TEAM", metric: "own-meter-bravo", value: 22 };
    const victimBilling = me === A
      ? { metric: "own-meter-bravo", value: 22 }
      : { metric: "own-meter-alpha", value: 11 };
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      plan: ownBilling.plan,
      live: { runs: 1, toolCalls: 0 },
    });
    assertExactOwnBillingMeters(
      r.json?.meters,
      { metric: ownBilling.metric, value: ownBilling.value },
      victimBilling,
      `${_dir} forged billing tenantId`,
    );
    assertNoLeak(r.text, them, "GET /billing/usage");
  });

  it.each([
    ["A", () => A],
    ["B", () => B],
  ])("%s cannot sync CRM through a server-wide HubSpot token", async (_dir, tenant) => {
    const me = tenant();
    const saved = { token: process.env.HUBSPOT_ACCESS_TOKEN, portal: process.env.HUBSPOT_PORTAL_ID };
    process.env.HUBSPOT_ACCESS_TOKEN = "operator-token-must-not-be-used";
    process.env.HUBSPOT_PORTAL_ID = "operator-portal";
    try {
      const r = await req("POST", "/api/v1/crm/sync", me.token, { companyId: me.companyId });
      expect(r.status).toBe(400);
      expect(r.text).toContain("HubSpot is not connected for this company");
    } finally {
      if (saved.token === undefined) delete process.env.HUBSPOT_ACCESS_TOKEN;
      else process.env.HUBSPOT_ACCESS_TOKEN = saved.token;
      if (saved.portal === undefined) delete process.env.HUBSPOT_PORTAL_ID;
      else process.env.HUBSPOT_PORTAL_ID = saved.portal;
    }
  });

});
