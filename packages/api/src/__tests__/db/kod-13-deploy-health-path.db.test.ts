// KOD-13 (BRA-520) and its link to KOD-04: the whole path with the switches on, over HTTP on a real
// PostgreSQL. Signed deliveries we made ourselves, no provider, no deployment; the one outgoing look at
// a service is a stand-in, so no request leaves the process.
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";
import { PAGE } from "../../modules/webhook/deploy-health-view";

bindEnvToTestDb();
const look = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async (original) => ({ ...(await original<typeof import("../../lib/ssrf")>()), safeExternalFetch: look }));
vi.mock("../../modules/pipeline/runner", async (original) => ({
  ...(await original<typeof import("../../modules/pipeline/runner")>()), enqueueRun: vi.fn(async () => undefined) }));
vi.mock("../../modules/billing/metering", async (original) => ({
  ...(await original<typeof import("../../modules/billing/metering")>()),
  claimQuota: vi.fn(async () => ({ claimed: true, value: 1, limit: 100 })) }));

const sha = () => randomUUID().replaceAll("-", "").padEnd(40, "0");

describe.skipIf(!hasTestDb)("KOD-13 deploy health, whole path", () => {
  const db = makeClient();
  const signing = randomUUID();
  let base = "", close = () => {};
  let a: Seed, b: Seed, slug: string, admin: string, member: string, outsider: string, stranger: string;

  const user = async (tenantId: string, companyId: string | null, role: "ADMIN" | "MEMBER") => {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role } });
    if (companyId) await db.companyMember.create({ data: { tenantId, userId: id, companyId, role: "MEMBER" } });
    return id;
  };
  const call = async (userId: string, method: string, path: string, body?: unknown, tenantId = a.tenantId) => {
    const signed = jwt.sign({ userId, tenantId, role: userId === admin ? "ADMIN" : "MEMBER" }, process.env.JWT_SECRET!, { expiresIn: "5m" });
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${signed}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
  const deliver = async (event: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    const at = String(Date.now());
    const res = await fetch(`${base}/hooks/${slug}/${event}`, { method: "POST", body, headers: { "content-type": "application/json",
      "x-webhook-timestamp": at, "x-webhook-signature": createHmac("sha256", signing).update(`${at}.${body}`).digest("hex") } });
    expect(res.status).toBe(200);
    return (await res.json() as { triggeredRuns: string[] }).triggeredRuns;
  };
  const merge = (commit: string, prNumber: number) => deliver("pull_request", { action: "closed", number: prNumber, repository: { full_name: "Acme/App" },
    pull_request: { merged: true, merge_commit_sha: commit, merged_at: new Date(Date.now() - 1000).toISOString(), base: { ref: "main" } } });
  const deploy = (commit: string, state: string, simulated = true) => deliver("deployment_status", { repository: { full_name: "Acme/App" }, deployment_status: { state },
    deployment: { id: Math.floor(Math.random() * 1e9), sha: commit, environment: "staging", payload: simulated ? { braavo_simulation: true } : {} } });
  const round = (prNumber: number, over: object = {}) => ({ version: "repair-round.v1", roundId: randomUUID(), repository: "Acme/App", prNumber,
    headSha: sha(), cause: "checks", outcome: "edits_kept", ...over });
  const page = async (query = "") => (await call(member, "GET", `/companies/${a.companyId}/deploy-health${query}`)).body;
  const until = async (check: () => Promise<boolean>) => { for (let i = 0; i < 100 && !await check(); i++) await new Promise(r => setTimeout(r, 50)); };

  beforeAll(async () => {
    a = await seedTenant(db, "kod13p");
    b = await seedTenant(db, "kod13q");
    slug = (await db.company.update({ where: { id: a.companyId }, data: { config: { webhookSecret: signing } } })).slug;
    await db.pipeline.create({ data: { companyId: a.companyId, name: "deploy check", trigger: "WEBHOOK", enabled: true,
      steps: [] as never, config: { webhookEvents: ["pull_request", "deployment_status"] } } });
    admin = await user(a.tenantId, a.companyId, "ADMIN");
    member = await user(a.tenantId, a.companyId, "MEMBER");
    outsider = await user(a.tenantId, null, "MEMBER");
    stranger = await user(b.tenantId, b.companyId, "MEMBER");
    const [{ webhookRouter }, { deployHealthRouter }, { errorHandler }] = await Promise.all([import("../../modules/webhook/router"),
      import("../../modules/webhook/deploy-health-router"), import("../../middleware/error")]);
    const app = express();
    app.use("/hooks", webhookRouter);
    app.use(express.json());
    app.use("/companies", deployHealthRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => { server.close(); };
  }, 60_000);
  beforeEach(() => {
    look.mockReset();
    for (const name of ["TRIGGER_ORIGIN_GATE", "DEPLOY_HEALTH_CORRELATION", "DEPLOY_HEALTH_PROBE"]) vi.stubEnv(name, "true");
  });
  afterAll(async () => { vi.unstubAllEnvs(); close(); await dropTenants(db, [a.tenantId, b.tenantId]); await db.$disconnect(); });

  it("links a merge to its repair rounds, and a deployment to the verdict, decision and approvals of its runs and to the service itself", async () => {
    const [commit, pr] = [sha(), 41];
    const [one, two] = [round(pr), round(pr, { cause: "conflict", outcome: "no_edits" })];
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, one)).status).toBe(201);
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, one)).body).toEqual({ status: "duplicate" });
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, { ...one, outcome: "stopped" })).status).toBe(409);
    expect((await call(admin, "POST", `/companies/${a.companyId}/repair-rounds`, one)).status).toBe(409); // somebody else's round
    await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, round(pr + 1)); // another pull request
    await merge(commit, pr);
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, two)).status).toBe(201); // reported after the merge

    const probes = { probes: [{ environment: "staging", url: "https://app.example.com/health" }] };
    expect((await call(member, "PUT", `/companies/${a.companyId}/deploy-health/probes`, probes)).status).toBe(403);
    expect((await call(admin, "PUT", `/companies/${a.companyId}/deploy-health/probes`, { probes: [{ environment: "staging", url: "http://app.example.com" }] })).status).toBe(400);
    expect((await call(admin, "PUT", `/companies/${a.companyId}/deploy-health/probes`, probes)).status).toBe(200);
    look.mockResolvedValue(new Response("down", { status: 503 }));
    const [runId] = await deploy(commit, "success");
    await db.run.update({ where: { id: runId }, data: { status: "COMPLETED", resultStatus: "UNVERIFIED", completedAt: new Date() } });
    await db.runStep.create({ data: { runId, stepIndex: 0, name: "check", reasoning: "r", status: "COMPLETED",
      output: { content: "DEPLOY_DECISION: keep\nLooked again.\nDEPLOY_DECISION: roll_back - the health page answers 503" } } });
    await db.approval.create({ data: { runId, type: "SPEND", status: "REJECTED", description: "x", decidedAt: new Date() } });
    await until(async () => (await page()).records[0].probe !== null);

    const { records } = await page();
    expect(look).toHaveBeenCalledTimes(1);
    expect(look.mock.calls[0][0]).toBe("https://app.example.com/health");
    expect(records[0]).toMatchObject({ kind: "health", sha: commit, prNumber: pr, reported: "healthy", state: "unhealthy", probe: { ok: false, status: 503 },
      runs: [{ runId, status: "COMPLETED", resultStatus: "UNVERIFIED", approvals: [{ type: "SPEND", status: "REJECTED" }],
        decision: { decision: "roll_back", reason: "the health page answers 503" } }] });
    expect(records[1]).toMatchObject({ kind: "merge", id: records[0].mergeRecordId, sha: commit, runs: [{ status: "PENDING", decision: null }] });
    for (const record of records.slice(0, 2)) expect(record.repairRounds.map((r: any) => [r.roundId, r.cause, r.outcome, r.reportedBy])).toEqual([
      [one.roundId, "checks", "edits_kept", member], [two.roundId, "conflict", "no_edits", member]]);
  });

  it("looks at nothing for a failed or a live deployment, or with the probe switch off", async () => {
    const commit = sha();
    await merge(commit, 60);
    await deploy(commit, "failure");
    await deploy(commit, "success", false);
    vi.stubEnv("DEPLOY_HEALTH_PROBE", "false");
    await deploy(commit, "success");
    const { records } = await page();
    expect(records.slice(0, 3).map((r: any) => [r.reported, r.state, r.probe])).toEqual([
      ["healthy", "healthy", null], ["live_deployment_not_accepted", "live_deployment_not_accepted", null], ["unhealthy", "unhealthy", null]]);
    expect(look).not.toHaveBeenCalled();
  });

  it("answers members of the company only, and nobody while the switch is off", async () => {
    const path = `/companies/${a.companyId}/deploy-health`;
    expect((await call(outsider, "GET", path)).status).toBe(404);
    expect((await call(outsider, "POST", `/companies/${a.companyId}/repair-rounds`, round(1))).status).toBe(404);
    expect((await call(stranger, "GET", path, undefined, b.tenantId)).status).toBe(404);
    expect((await call(stranger, "POST", `/companies/${a.companyId}/repair-rounds`, round(1), b.tenantId)).status).toBe(404);
    expect((await call(member, "GET", `${path}?before=nothing`)).status).toBe(400);
    vi.stubEnv("DEPLOY_HEALTH_CORRELATION", "false");
    expect((await call(member, "GET", path)).status).toBe(404);
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, round(1))).status).toBe(404);
    for (const who of [admin, member, outsider])
      expect((await call(who, "PUT", `${path}/probes`, { probes: [] })).status).toBe(404);
  });

  it("finds a merge record behind thousands of others, shows every page, and both lookups are served by the index alone", async () => {
    const commit = sha();
    await merge(commit, 70);
    // 3,000 other merges of this company, over 33 hours, among other events of its tenant and the merges of another company:
    // none of them may hide the one above.
    await db.$executeRawUnsafe(`INSERT INTO activity_log (id, tenant_id, actor, action, resource, resource_id, details, created_at)
      SELECT gen_random_uuid()::text, CASE WHEN i % 10 < 5 THEN $1 ELSE $3 END, 'webhook', CASE WHEN i % 10 BETWEEN 1 AND 4 THEN 'webhook.push' ELSE 'deploy_health.merge_record' END, 'company', CASE WHEN i % 10 < 5 THEN $2 ELSE $4 END,
        jsonb_build_object('repository', 'acme/app', 'mergeCommitSha', md5(i::text) || '00000000', 'prNumber', i, 'signedAtMs', 1, 'mergedAtMs', 1),
        now() at time zone 'utc' - i * interval '4 seconds' FROM generate_series(1, 30000) i`, a.tenantId, a.companyId, b.tenantId, b.companyId);
    await deploy(commit, "failure");
    const first = await page();
    expect(first.records[0]).toMatchObject({ kind: "health", reported: "unhealthy", prNumber: 70 });
    const seen = new Set<string>(first.records.map((r: any) => r.id));
    let next = first.next;
    for (let i = 0; i < 3; i++) { const more = await page(`?before=${next}`); for (const r of more.records) seen.add(r.id); next = more.next; }
    expect(seen.size).toBe(4 * PAGE);

    // The statements Prisma sends for the two lookups, on a private copy of the rows with this one index, built from its
    // definition in the catalogue. On the shared table the planner's choice depends on what the other test files left there;
    // here it reads by this index or reads everything, and what it read is counted.
    await db.$transaction(async (tx) => {
      const [own] = await tx.$queryRawUnsafe<{ def: string; valid: boolean }[]>(`SELECT pg_get_indexdef(indexrelid) AS def, indisvalid AS valid
        FROM pg_index WHERE indexrelid = to_regclass('public.activity_log_deploy_health_idx')`);
      expect(own?.valid).toBe(true);
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE kod13_log ON COMMIT DROP AS SELECT * FROM public.activity_log WHERE tenant_id IN ('${a.tenantId}', '${b.tenantId}')`);
      await tx.$executeRawUnsafe(own.def.replace("ON public.activity_log ", "ON kod13_log "));
      await tx.$executeRawUnsafe("ANALYZE kod13_log");
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      const explain = async (sql: string, ...values: unknown[]) =>
        JSON.stringify(await tx.$queryRawUnsafe(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${sql}`, ...values));
      /** Rows the plan took from the index or the table, those its filter dropped included. */
      const read = (json: string) => {
        const walk = (n: any): number => (/Scan/.test(n["Node Type"]) && n["Node Type"] !== "Bitmap Heap Scan"
          ? n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0) : 0) + (n.Plans ?? []).reduce((sum: number, c: any) => sum + walk(c), 0);
        return walk(JSON.parse(json)[0]["QUERY PLAN"][0].Plan);
      };
      const since = new Date(Date.now() - 25 * 3_600_000);
      const lookup = `SELECT id, details FROM kod13_log WHERE tenant_id = $1 AND created_at >= $2 AND resource_id = $3 AND action = $4
        AND (details #> ARRAY['mergeCommitSha']::text[])::jsonb = $5::jsonb ORDER BY created_at ASC, id ASC LIMIT 1`;
      const values = [a.tenantId, since, a.companyId, "deploy_health.merge_record", JSON.stringify(commit)];
      const mine = { tenantId: a.tenantId, resourceId: a.companyId, action: { in: ["deploy_health.merge_record", "deploy_health.record"] } };
      const all = await tx.activityLog.count({ where: mine });
      const recent = await tx.activityLog.count({ where: { ...mine, createdAt: { gte: since } } });
      expect(all).toBeGreaterThan(3_000);
      expect(recent).toBeLessThan(2_500);

      const one = await explain(lookup, ...values);
      expect(one).toContain("activity_log_deploy_health_idx");
      expect(read(one)).toBeGreaterThan(0);
      expect(read(one)).toBeLessThanOrEqual(recent); // records of this company inside the window, no other row
      const list = await explain(`SELECT id FROM kod13_log WHERE tenant_id = $1 AND resource_id = $2 AND action IN ($3, $4)
        ORDER BY created_at DESC, id DESC LIMIT ${PAGE + 1}`, a.tenantId, a.companyId, "deploy_health.merge_record", "deploy_health.record");
      expect(list).toContain("activity_log_deploy_health_idx");
      expect(read(list)).toBeLessThanOrEqual(all);
      const other = await explain(lookup.replace("action = $4", "lower(action) = $4"), ...values); // the check can fail
      expect(other).not.toContain("activity_log_deploy_health_idx");
      expect(read(other)).toBeGreaterThan(30_000);

      // Prisma sends prepared statements: used again and again, the statement can still be served by the partial index. Which of
      // the table's other indexes the planner prefers on a given day is its choice and is not checked here.
      await tx.$executeRawUnsafe(`PREPARE kod13 (text, timestamp, text, text, jsonb) AS ${lookup}`);
      const args = `'${a.tenantId}', '${since.toISOString()}', '${a.companyId}', 'deploy_health.merge_record', '"${commit}"'`;
      for (let i = 0; i < 8; i++) await tx.$queryRawUnsafe(`EXECUTE kod13 (${args})`);
      expect(JSON.stringify(await tx.$queryRawUnsafe(`EXPLAIN (FORMAT JSON) EXECUTE kod13 (${args})`))).toContain("activity_log_deploy_health_idx");
      await tx.$executeRawUnsafe("DEALLOCATE kod13");
    }, { timeout: 30_000 });
  }, 60_000);

  it("stops storing rounds of one pull request at the bound, counting every row", async () => {
    const { pullResource, MAX_ROUNDS_PER_PULL, REPAIR_ROUND_ACTION } = await import("../../modules/webhook/repair-rounds");
    const first = round(90);
    await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, first);
    await db.activityLog.createMany({ data: Array.from({ length: MAX_ROUNDS_PER_PULL - 1 }, () => ({ tenantId: a.tenantId, actor: member,
      action: REPAIR_ROUND_ACTION, resource: "pull_request", resourceId: pullResource(a.companyId, "acme/app", 90), details: {} })) });
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, round(90))).status).toBe(429);
    expect((await call(member, "POST", `/companies/${a.companyId}/repair-rounds`, first)).body).toEqual({ status: "duplicate" });
  });
});
