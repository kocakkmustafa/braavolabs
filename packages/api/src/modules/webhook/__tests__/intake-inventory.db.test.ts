/**
 * ENT-07 activation inventory on real Postgres. Seeds with the owner; the inventory reads with
 * the runtime connection (TEST_RUNTIME_DATABASE_URL: the restricted `aicos_app` role in CI's
 * second pass, else the owner) through the script's own read-only client. Skips unless
 * TEST_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { TEST_DB_URL, TEST_RUNTIME_DB_URL, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";
import { withGrant } from "../intake-source";
import { inventory, main, readOnlyClient } from "../../../scripts/ent-07-intake-inventory";

const d = hasTestDb ? describe : describe.skip;

d("ENT-07 activation inventory on real Postgres", () => {
  let owner: PrismaClient;
  let reader: PrismaClient;
  let a: Seed;
  let b: Seed;
  let grantSecret = "";
  const ids: Record<string, string> = {};
  const readUrl = () => (TEST_RUNTIME_DB_URL ?? TEST_DB_URL)!;

  beforeAll(async () => {
    owner = makeClient();
    a = await seedTenant(owner, "ent07inva");
    b = await seedTenant(owner, "ent07invb");
    const granted = withGrant({ webhookSecret: "a-company-secret-xyz" }, "slack", "u1", new Date());
    grantSecret = granted.secret;
    await owner.company.update({ where: { id: a.companyId }, data: { config: granted.config } });
    await owner.company.update({ where: { id: b.companyId }, data: { config: { webhookSecret: "b-company-secret-xyz" } } });
    const mk = async (key: string, companyId: string, config: unknown, enabled = true) => {
      ids[key] = randomUUID();
      await owner.pipeline.create({
        data: { id: ids[key], companyId, name: `secret-pipeline-name-${key}`, trigger: "WEBHOOK", enabled, steps: [] as never, config: config as never },
      });
    };
    await mk("aIssue", a.companyId, { webhookTemplate: { templateId: "github-issue-created", provider: "GitHub", eventType: "issues" } });
    await mk("aSlack", a.companyId, { webhookEvents: ["message.channels"] });
    await mk("aPush", a.companyId, { webhookTemplate: { templateId: "github-push", provider: "GitHub", eventType: "push" } });
    await mk("aOff", a.companyId, { webhookEvents: ["jira:issue_created"] }, false);
    await mk("bUndeclared", b.companyId, {});
    await mk("bJira", b.companyId, { webhookEvents: ["jira:issue_created"] });
    const log = (tenantId: string, companyId: string, action: string, n: number) =>
      owner.activityLog.createMany({
        data: Array.from({ length: n }, () => ({ tenantId, actor: "webhook", action, resource: "company", resourceId: companyId, details: {} })),
      });
    await log(a.tenantId, a.companyId, "webhook.issues", 2);
    await log(a.tenantId, a.companyId, "webhook.push", 3);
    await log(a.tenantId, a.companyId, "webhook.origin_gate", 4); // not a delivery
    await log(b.tenantId, b.companyId, "webhook.jira_issue_created", 1);
    // Other webhook.* audit rows as the router writes them (actor = the admin, not "webhook"): not deliveries.
    await owner.activityLog.createMany({
      data: [
        { tenantId: a.tenantId, actor: "u1", action: "webhook.intake_source.grant", resource: "company", resourceId: a.companyId, details: {} },
        { tenantId: a.tenantId, actor: "u1", action: "webhook.template.install", resource: "pipeline", resourceId: ids.aIssue, details: {} },
      ],
    });
    reader = readOnlyClient(readUrl());
  }, 120_000);

  afterAll(async () => {
    await reader?.$disconnect();
    await dropTenants(owner, [a?.tenantId, b?.tenantId].filter(Boolean) as string[]);
    await owner?.$disconnect();
  });

  it("maps every seeded company and pipeline with the right verdict", async () => {
    const { reports } = await inventory(reader, 30);
    const ra = reports.find((r) => r.companyId === a.companyId)!;
    const rb = reports.find((r) => r.companyId === b.companyId)!;
    expect(ra && rb).toBeTruthy();
    const v = (r: typeof ra, key: string) => r.pipelines.find((p) => p.pipelineId === ids[key])!;
    expect(v(ra, "aIssue")).toMatchObject({ verdict: "stops_until_granted", intakeSources: ["github"], deliveriesToday: 5, deliveriesDeclared: 2, deliveriesUndeclared: 3 });
    expect(v(ra, "aSlack").verdict).toBe("stops_until_sender_switches");
    expect(v(ra, "aPush")).toMatchObject({ verdict: "continues", deliveriesDeclared: 3 });
    expect(v(ra, "aOff").verdict).toBe("not_receiving");
    expect(ra).toMatchObject({ grantsNeeded: ["github"], sendersToSwitch: ["slack"], deliveriesInWindow: 5, webhookSecretConfigured: true });
    expect(v(rb, "bUndeclared").verdict).toBe("stops_oto09_undeclared");
    expect(v(rb, "bJira").verdict).toBe("stops_until_granted");
    expect(rb.grantsNeeded).toEqual(["jira"]);
    // A tenant's MANUAL seed pipeline is not part of the inventory.
    expect(ra.pipelines.some((p) => p.pipelineId === a.pipelineId)).toBe(false);
  });

  it("the script's client cannot write (session is read only)", async () => {
    await expect(owner.company.findUniqueOrThrow({ where: { id: b.companyId } })).resolves.toBeTruthy();
    await expect(reader.company.update({ where: { id: b.companyId }, data: { description: "x" } })).rejects.toThrow(/read-only/);
    const row = await owner.company.findUniqueOrThrow({ where: { id: b.companyId } });
    expect(row.description).toBeNull();
  });

  it("the --execute --json output carries no secret, pipeline name or URL", async () => {
    const out = await main(["--execute", "--json"], { INVENTORY_DATABASE_URL: readUrl() });
    const parsed = JSON.parse(out);
    expect(parsed.connection).toBe("INVENTORY_DATABASE_URL");
    expect(out).toContain(ids.aIssue);
    for (const leak of [grantSecret, "a-company-secret-xyz", "b-company-secret-xyz", "secret-pipeline-name", readUrl()]) {
      expect(out).not.toContain(leak);
    }
    const text = await main(["--execute"], { INVENTORY_DATABASE_URL: readUrl() });
    expect(text).toContain("GRANT BEFORE FLAG: github");
    expect(text).not.toContain(grantSecret);
  });
});
