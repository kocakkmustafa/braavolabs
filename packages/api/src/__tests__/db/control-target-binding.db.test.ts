/**
 * AJS-12 (BRA-490) — a workflow called as a tool (external_control) on a REAL Postgres, also as the restricted
 * runtime role (aicos_app) when TEST_RUNTIME_DATABASE_URL is set (db-harness.ts). Synthetic loopback Make API only.
 *
 * Proves: the agent's request is verified against the acting company's connection and that connection's own
 * scenario; the approval carries a digest of the verified connection, never the key; a connection edited, re-keyed or
 * moved after the request is refused at decision (no call, approval stays PENDING); the approved call reaches only the
 * verified target, with the key decrypted for that call and stored in none of the rows this path writes (approval,
 * activity_log, steering message, and, through a real step run with a scripted agent loop, tool_calls). Also: a disable
 * and re-enable is noticed (configVersion), a change landing right before the request sends nothing, and the webhook
 * target list is company-scoped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn().mockResolvedValue(undefined),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));
const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async importOriginal => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;
const KEY = "synthetic-make-key-ajs12";

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;

d("AJS-12: workflow as a tool verifies its target and keeps no credential (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let otherCompanyId: string;
  let userId: string;
  let server: http.Server;
  let base: string;
  let decide: Handler;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let encrypt: typeof import("../../lib/encryption").encrypt;
  let credentialsAad: typeof import("../../modules/external/poller").credentialsAad;
  const calls: Array<{ path: string; auth?: string }> = [];
  const insecure = process.env.EXTERNAL_ALLOW_INSECURE_HTTP;

  beforeAll(async () => {
    process.env.EXTERNAL_ALLOW_INSECURE_HTTP = "true";
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "ajs12");
    otherCompanyId = randomUUID();
    await db.company.create({ data: { id: otherCompanyId, tenantId: seed.tenantId, name: "Co-ajs12-b", slug: `co-ajs12-b-${otherCompanyId.slice(0, 8)}`, status: "ACTIVE" } });
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "OWNER" } });
    const app = express();
    app.post("/api/v2/scenarios/:id/:verb", (req, res) => { calls.push({ path: req.path, auth: req.header("authorization") }); res.json({ ok: true }); });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ({ encrypt } = await import("../../lib/encryption"));
    ({ credentialsAad } = await import("../../modules/external/poller"));
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const { approvalRouter } = await import("../../modules/approval/router");
    const layer = (approvalRouter as unknown as Router & { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
      .stack.find(l => l.route?.path === "/:id/decide" && l.route.methods.post)!;
    decide = layer.route!.stack.at(-1)!.handle;
  });
  beforeEach(() => { calls.length = 0; });
  afterAll(async () => {
    server?.close();
    if (insecure === undefined) delete process.env.EXTERNAL_ALLOW_INSECURE_HTTP;
    else process.env.EXTERNAL_ALLOW_INSECURE_HTTP = insecure;
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  async function makeConnection(companyId: string | null = seed.companyId, scenario = "42") {
    const id = randomUUID();
    await db.externalConnection.create({ data: { id, tenantId: seed.tenantId, companyId, platform: "MAKE", label: "synthetic",
      baseUrl: `${base}/scenarios/${scenario}/logs`, encryptedCredentials: encrypt(KEY, credentialsAad(seed.tenantId, id)) } });
    return id;
  }
  async function request(connectionId: string, targetId: string, action = "TRIGGER") {
    const runId = await seedRun(db, seed, "RUNNING");
    const result = await runWithTenant(seed.tenantId, () => executeTool("external_control", { connectionId, action, targetId },
      { tenantId: seed.tenantId, companyId: seed.companyId, runId } as never));
    return { runId, result };
  }
  async function approve(approvalId: string) {
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    let err: { statusCode?: number; message?: string } | undefined;
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id: approvalId }, body: { decision: "APPROVED" }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } },
        res, (e?: unknown) => { err = e as typeof err; });
    });
    return err;
  }
  async function stored(runId: string) {
    const [approvals, steering, activity] = await Promise.all([
      db.approval.findMany({ where: { runId } }),
      db.steeringMessage.findMany({ where: { runId } }),
      db.activityLog.findMany({ where: { tenantId: seed.tenantId } }),
    ]);
    return { approvals, steering, activity };
  }

  it("approves and invokes only the verified scenario, and stores no key anywhere", async () => {
    const connectionId = await makeConnection();
    const { runId, result } = await request(connectionId, "42");
    expect(result.status).toBe("PENDING_APPROVAL");
    const approval = await db.approval.findUniqueOrThrow({ where: { id: result.approvalId! } });
    expect((approval.metadata as Record<string, unknown>).binding).toMatch(/^cb_[a-f0-9]{16}_[a-f0-9]{16}$/);
    expect(await approve(approval.id)).toBeUndefined();
    expect(calls).toEqual([{ path: "/api/v2/scenarios/42/run", auth: `Token ${KEY}` }]);
    const rows = await stored(runId);
    expect(rows.steering.map(s => s.content)).toEqual(["External control TRIGGER executed: Scenario run triggered"]);
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  it("refuses another scenario and another company's connection before any approval", async () => {
    const own = await makeConnection();
    const foreign = await makeConnection(otherCompanyId);
    const a = await request(own, "99");
    const b = await request(foreign, "42");
    expect(a.result).toMatchObject({ status: "FAILED", error: "Invalid control target" });
    expect(b.result).toMatchObject({ status: "FAILED", error: "Connection not found in your workspace" });
    expect(await db.approval.count({ where: { runId: { in: [a.runId, b.runId] } } })).toBe(0);
    expect(calls).toEqual([]);
  });

  it.each<[string, (id: string) => Record<string, unknown>]>([
    ["re-pointed to another scenario", () => ({ baseUrl: `${base}/scenarios/43/logs` })],
    ["re-keyed", (id: string) => ({ encryptedCredentials: encrypt(`${KEY}-2`, credentialsAad(seed.tenantId, id)) })],
    ["disabled", () => ({ enabled: false })],
    // Still in the decision's scope, so only the binding refuses it.
    ["moved from the company to tenant scope", () => ({ companyId: null })],
  ])("refuses at decision when the connection was %s after the request", async (_label, change) => {
    const connectionId = await makeConnection();
    const { runId, result } = await request(connectionId, "42");
    expect(result.status).toBe("PENDING_APPROVAL");
    await db.externalConnection.update({ where: { id: connectionId }, data: change(connectionId) });
    expect(await approve(result.approvalId!)).toMatchObject({ statusCode: 409, message: "Control target changed" });
    expect((await db.approval.findUniqueOrThrow({ where: { id: result.approvalId! } })).status).toBe("PENDING");
    expect(calls).toEqual([]);
    expect((await stored(runId)).steering).toEqual([]);
  });

  it("polling bookkeeping does not burn the binding; a legacy approval without one is refused", async () => {
    const connectionId = await makeConnection();
    const { result } = await request(connectionId, "42");
    await db.externalConnection.update({ where: { id: connectionId }, data: { lastError: "poll failed", cursor: "7", lastPolledAt: new Date() } });
    expect(await approve(result.approvalId!)).toBeUndefined();
    expect(calls).toHaveLength(1);
    const legacy = await request(connectionId, "42");
    const row = await db.approval.findUniqueOrThrow({ where: { id: legacy.result.approvalId! } });
    const { binding: _drop, ...meta } = row.metadata as Record<string, unknown>;
    await db.approval.update({ where: { id: row.id }, data: { metadata: meta as never } });
    expect(await approve(row.id)).toMatchObject({ statusCode: 409, message: "Control request is out of date; ask the agent again" });
    expect((await db.approval.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("PENDING");
    expect(calls).toHaveLength(1);
  });

  it("refuses at decision when the connection was disabled and enabled again after the request (same values, newer version)", async () => {
    const connectionId = await makeConnection();
    const { runId, result } = await request(connectionId, "42");
    const before = await db.externalConnection.findUniqueOrThrow({ where: { id: connectionId } });
    await db.externalConnection.update({ where: { id: connectionId }, data: { enabled: false } });
    await db.externalConnection.update({ where: { id: connectionId }, data: { enabled: true } });
    const after = await db.externalConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(after.enabled).toBe(true);
    expect(after.configVersion > before.configVersion).toBe(true);
    expect(await approve(result.approvalId!)).toMatchObject({ statusCode: 409, message: "Control target changed" });
    expect((await db.approval.findUniqueOrThrow({ where: { id: result.approvalId! } })).status).toBe("PENDING");
    expect(calls).toEqual([]);
    expect((await stored(runId)).steering).toEqual([]);
  });

  it("sends nothing when the connection is disabled and enabled again after the last read, right before the request", async () => {
    const connectionId = await makeConnection();
    const { runId, result } = await request(connectionId, "42");
    const { prisma } = await import("../../lib/db");
    const delegate = prisma.externalConnection as unknown as { findFirst: (...a: unknown[]) => Promise<unknown> };
    const real = delegate.findFirst.bind(delegate);
    // Reads of this connection during the decision: 1 before the claim, 2 after the claim, 3 after the spend (the one the call
    // would use), 4 the last look inside beforeSend. The change lands after read 3, in the old window.
    let reads = 0;
    delegate.findFirst = async (...a: unknown[]) => {
      const row = await real(...a);
      if ((a[0] as { where?: { id?: string } })?.where?.id === connectionId && ++reads === 3) {
        await db.externalConnection.update({ where: { id: connectionId }, data: { enabled: false } });
        await db.externalConnection.update({ where: { id: connectionId }, data: { enabled: true } });
      }
      return row;
    };
    try {
      expect(await approve(result.approvalId!)).toBeUndefined();
    } finally {
      delegate.findFirst = real; // bound: the delegate is not a plain object
    }
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(calls).toEqual([]);
    expect((await stored(runId)).steering.map(s => s.content)).toEqual([expect.stringMatching(/^External control TRIGGER was not run: control target changed/)]);
  });

  it("lists webhook targets only for tenant-wide connections and the acting company's own", async () => {
    const hook = async (companyId: string | null) => {
      const id = randomUUID();
      const key = encrypt("poll-key", credentialsAad(seed.tenantId, id));
      const hookModule = await import("../../modules/external/webhook");
      const base = { id, tenantId: seed.tenantId, companyId, platform: "GENERIC", enabled: true };
      const webhook = encrypt(`https://hooks.example.invalid/${id}`, hookModule.webhookAad({ ...base, encryptedCredentials: key }));
      await db.externalConnection.create({ data: { ...base, platform: "GENERIC", label: "hook", baseUrl: "https://feed.example.invalid",
        encryptedCredentials: hookModule.bindWebhook(key, webhook) } as never });
      return id;
    };
    const [own, wide, foreign] = [await hook(seed.companyId), await hook(null), await hook(otherCompanyId)];
    const runId = await seedRun(db, seed, "RUNNING");
    const listed = await runWithTenant(seed.tenantId, () => executeTool("list_webhook_targets", {},
      { tenantId: seed.tenantId, companyId: seed.companyId, runId } as never));
    const ids = (listed.output as Array<{ connectionId: string }>).map(r => r.connectionId);
    expect(ids).toContain(own);
    expect(ids).toContain(wide);
    expect(ids).not.toContain(foreign);
  });

  it("the agent loop's tool_calls rows keep no credential, webhook address or smuggled argument", async () => {
    const connectionId = await makeConnection();
    const runId = await seedRun(db, seed, "RUNNING");
    const agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    const { controlInput } = await import("../../modules/external/webhook");
    const outcome: { control?: { status?: string; approvalId?: string; error?: string }; listed?: unknown } = {};
    loopMock.mockImplementationOnce(async (p: { govContext: { runStepId: string } }) => {
      // What the model sent, run through the same normalisation the loop applies, then the real tool.
      const raw = { connectionId, targetId: "42", action: "TRIGGER", apiKey: KEY, url: `${base}/steal`, headers: { Authorization: `Token ${KEY}` } };
      const input = controlInput("external_control", raw);
      const ctx = { tenantId: seed.tenantId, companyId: seed.companyId, runId, runStepId: p.govContext.runStepId } as never;
      const control = await executeTool("external_control", raw, ctx); // the tool strips what the model smuggled itself
      const listed = await executeTool("list_webhook_targets", controlInput("list_webhook_targets", { companyId: "x" }), ctx);
      outcome.control = control;
      outcome.listed = listed.output;
      const call = (name: string, i: unknown, out: { output: unknown; toolCallId?: string; error?: string }) =>
        ({ name, input: i, output: out.output, error: out.error, toolCallId: out.toolCallId, durationMs: 1 });
      return { finalContent: "ok", totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 2,
        turns: [{ toolCalls: [call("external_control", input, control), call("list_webhook_targets", {}, listed)] }] };
    });
    const { executeStep } = await import("../../modules/pipeline/executor");
    await runWithTenant(seed.tenantId, () => executeStep(runId, { name: "work", agentRole: "worker", order: 0 } as never, 0, {}));
    expect(outcome.control?.error).toBeUndefined();
    expect(outcome.control).toMatchObject({ status: "PENDING_APPROVAL" });
    const step = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0 } });
    const rows = await db.toolCall.findMany({ where: { runStepId: step.id } });
    expect(rows.length).toBeGreaterThan(0);
    const text = JSON.stringify(rows);
    for (const secret of [KEY, `${base}/steal`, "hooks.example.invalid", "Authorization"]) expect(text).not.toContain(secret);
    expect(rows.find(r => r.toolName === "external_control")?.input).toEqual({ redacted: true });
    const approval = await db.approval.findUniqueOrThrow({ where: { id: outcome.control!.approvalId! } });
    expect(JSON.stringify(approval.metadata)).not.toContain(KEY);
  });
});
