/**
 * KOD-13 (BRA-520) — the merge record lookup on real Postgres (JSON path filters on
 * activity_log.details). The code under test runs on the runtime connection: the restricted
 * `aicos_app` role when TEST_RUNTIME_DATABASE_URL is set, else the owner. Seeds and assertions
 * use the owner. Skips unless TEST_DATABASE_URL is set (see db-harness.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  TEST_DB_URL,
  TEST_RUNTIME_DB_URL,
  dropTenants,
  hasTestDb,
  makeClient,
  seedTenant,
  type Seed,
} from "../../../__tests__/db/db-harness";
import { recordDeployHealth, type DeployHealthDb } from "../deploy-health";

const d = hasTestDb ? describe : describe.skip;

const SHA = "d".repeat(40);
const MERGED_AT = new Date(Date.now() - 5000).toISOString();
const BY = { proof: "company_signature" as const, runIds: [] };
const merged = (repo = "acme/app", sha = SHA) => ({
  action: "closed",
  number: 11,
  pull_request: { merged: true, merge_commit_sha: sha, merged_at: MERGED_AT, base: { ref: "main" } },
  repository: { full_name: repo },
});
const simDeploy = (state = "success") => ({
  deployment: { id: 5, sha: SHA, environment: "staging", payload: { braavo_simulation: true } },
  deployment_status: { state },
  repository: { full_name: "acme/app" },
});

d("KOD-13 deploy health on real Postgres", () => {
  let owner: PrismaClient;
  let runtime: PrismaClient;
  let a: Seed;
  let b: Seed;
  let a2CompanyId: string;
  const T0 = Date.now();

  beforeAll(async () => {
    owner = makeClient();
    runtime = new PrismaClient({ datasources: { db: { url: TEST_RUNTIME_DB_URL ?? TEST_DB_URL! } } });
    a = await seedTenant(owner, "kod13a");
    b = await seedTenant(owner, "kod13b");
    const a2 = await owner.company.create({
      data: { tenantId: a.tenantId, name: "Co-kod13a2", slug: `co-kod13a2-${a.tenantId.slice(0, 8)}`, status: "ACTIVE" },
    });
    a2CompanyId = a2.id;
  });

  afterAll(async () => {
    await dropTenants(owner, [a?.tenantId, b?.tenantId].filter(Boolean) as string[]);
    await owner?.$disconnect();
    await runtime?.$disconnect();
  });

  const db = () => runtime as unknown as DeployHealthDb;

  it("runs as the intended role", async () => {
    const [{ current_user }] = await runtime.$queryRaw<Array<{ current_user: string }>>`SELECT current_user`;
    if (TEST_RUNTIME_DB_URL) expect(current_user).toBe("aicos_app");
    else expect(current_user).not.toBe("aicos_app");
  });

  it("matches only the same tenant, company, repository and SHA; the first merge anchors the window", async () => {
    // Decoys: same SHA in another tenant, another company of the same tenant, another repository.
    await recordDeployHealth(db(), {
      ...BY,
      tenantId: b.tenantId,
      companyId: b.companyId,
      event: "pull_request",
      payload: merged(),
      signedAtMs: T0 - 1000,
    });
    await recordDeployHealth(db(), {
      ...BY,
      tenantId: a.tenantId,
      companyId: a2CompanyId,
      event: "pull_request",
      payload: merged(),
      signedAtMs: T0 - 1000,
    });
    await recordDeployHealth(db(), {
      ...BY,
      tenantId: a.tenantId,
      companyId: a.companyId,
      event: "pull_request",
      payload: merged("acme/other"),
      signedAtMs: T0 - 1000,
    });

    const none = await recordDeployHealth(db(), {
      ...BY,
      tenantId: a.tenantId,
      companyId: a.companyId,
      event: "deployment_status",
      payload: simDeploy(),
      signedAtMs: T0,
    });
    expect(none).toEqual({ recorded: "health", outcome: "no_merge_record", mergeRecordId: null });

    const first = await recordDeployHealth(db(), {
      ...BY,
      tenantId: a.tenantId,
      companyId: a.companyId,
      event: "pull_request",
      payload: merged(),
      signedAtMs: T0 - 5000,
    });
    expect(first.recorded).toBe("merge");
    // A redelivery is not stored, so it cannot restart the post-merge window.
    const again = await recordDeployHealth(db(), {
      ...BY,
      tenantId: a.tenantId,
      companyId: a.companyId,
      event: "pull_request",
      payload: merged(),
      signedAtMs: T0 - 2000,
    });
    expect(again.recorded).toBe("merge_duplicate");
    const mergeRows = await owner.activityLog.findMany({
      where: {
        tenantId: a.tenantId,
        resourceId: a.companyId,
        action: "deploy_health.merge_record",
        details: { path: ["repository"], equals: "acme/app" },
      },
    });
    expect(mergeRows).toHaveLength(1);
    const expectedId = mergeRows[0].id;

    const hit = await recordDeployHealth(db(), {
      ...BY,
      tenantId: a.tenantId,
      companyId: a.companyId,
      event: "deployment_status",
      payload: simDeploy("failure"),
      signedAtMs: T0,
    });
    expect(hit).toEqual({ recorded: "health", outcome: "unhealthy", mergeRecordId: expectedId });

    const rows = await owner.activityLog.findMany({
      where: { tenantId: a.tenantId, action: "deploy_health.record" },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => (r.details as { outcome: string }).outcome)).toEqual(["no_merge_record", "unhealthy"]);
    expect(rows[1].details).toMatchObject({ mergedAtMs: Math.min(T0 - 5000, Date.parse(MERGED_AT)), deliveredAtMs: T0, liveDeployment: false, prNumber: 11 });
    // Nothing leaked into the other tenant.
    expect(await owner.activityLog.count({ where: { tenantId: b.tenantId, action: "deploy_health.record" } })).toBe(0);
  });
});
