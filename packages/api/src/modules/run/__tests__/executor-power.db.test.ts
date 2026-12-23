import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

// MOB-05: the whole server path over HTTP with COMPUTER_SLEEP_EVENTS on: the assigned computer signs that it goes to
// sleep and wakes, and the owner's phone reads the run. Real routers, database and signatures; only the sign-in is a stand-in.
vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../../middleware/auth", async original => ({ ...await original<object>(), authMiddleware: async (req: any, res: any, next: any) => {
  const [tenantId, userId] = String(req.headers.authorization ?? "").replace("Bearer ", "").split(":");
  if (!userId) return res.sendStatus(401);
  req.auth = { tenantId, userId, role: "OWNER" };
  const { runWithTenant } = await import("../../../lib/tenant-context");
  runWithTenant(tenantId, async () => next());
} }));
bindEnvToTestDb();
afterEach(() => vi.unstubAllEnvs());

async function keypair() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  return { publicKey, sign: async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    k.privateKey, new TextEncoder().encode(input))).toString("base64url") };
}

describe.skipIf(!hasTestDb)("computer sleep events", () => {
  it("a sleeping computer is shown as asleep, gets no work, and cannot use its old lease after waking", async () => {
    for (const k of ["WORK_SESSIONS", "RUN_RECEIPT_USAGE", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"]) vi.stubEnv(k, "true");
    vi.stubEnv("COMPUTER_SLEEP_EVENTS", "");
    const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
    const { statement, computerIdFor } = await import("../executor-contract");
    const { dispatchEffect } = await import("../executor-dispatch");
    const express = (await import("express")).default;
    const { executorRouter } = await import("../executor.router");
    const { runRouter } = await import("../router");
    const db = makeClient();
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "power");
    const app = express();
    app.use(express.json());
    app.use("/executor", executorRouter());
    app.use("/executor/v1", executorRouter());
    app.use("/runs", runRouter);
    app.use((err: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err) }));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const userId = randomUUID(), strangerId = randomUUID();
    const actor = { tenantId, userId };
    const http = async (path: string, body?: unknown, who = userId) => {
      const res = await fetch(base + path, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        headers: { authorization: `${tenantId}:${who}`, "content-type": "application/json" } });
      const text = await res.text();
      return { status: res.status, json: text.startsWith("{") ? JSON.parse(text) : null };
    };
    try {
      await db.user.createMany({ data: [userId, strangerId].map(id => ({ id, tenantId, email: id + "@example.test", role: "OWNER" as const, emailVerifiedAt: new Date() })) });
      await db.companyMember.createMany({ data: [userId, strangerId].map(id => ({ tenantId, companyId, userId: id, role: "OWNER" as const })) });
      const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
      const k = await keypair();
      const me = { computerId: computerIdFor(actor, k.publicKey), keyId: "desk", connectionId: randomUUID() };
      const enroll = { computerId: me.computerId, keyId: me.keyId, publicKey: k.publicKey, issuedAtMs: Date.now() };
      expect((await http("/executor/enroll", { ...enroll, signature: await k.sign(statement.enroll(actor, enroll)) })).status).toBe(201);

      const start = async (input: object = { path: "notes.md" }) => {
        const run = await db.$transaction(async tx => {
          await joinWorkSession(tx, actor, companyId, sessionId);
          return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId, trigger: "manual", status: "PENDING" } });
        });
        await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
        const attempt = new Date();
        const { id: stepId } = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING",
          startedAt: attempt, input } });
        return { runId: run.id, stepId, attempt };
      };
      const claim = async () => {
        const { runId, stepId, attempt } = await start();
        const { claimAssignment } = await import("../executor-dispatch");
        const { readWorkSession } = await import("../../../lib/work-session");
        const { revision } = (await db.$transaction(tx => readWorkSession(tx, actor, runId)))!;
        const at = { ...actor, runId, stepId, attempt, sessionId, revision };
        const body = { ...me, issuedAtMs: Date.now() };
        const assignmentId = (await claimAssignment(actor, at, { ...body, signature: await k.sign(statement.claim(at, body)) }))!;
        expect(assignmentId).toBeTruthy();
        return { runId, stepId, assignmentId, attempt };
      };
      const report = async (assignmentId: string, sequence: number) => {
        const body = { ...me, assignmentId, sequence, event: "running", issuedAtMs: Date.now() };
        return (await http("/executor/reports", { ...body, signature: await k.sign(statement.report(actor, body)) })).status;
      };
      const signed = async (assignmentId: string, event: string, more: { key?: typeof k; issuedAtMs?: number; connectionId?: string; v?: number } = {}) => {
        const body = { ...me, connectionId: more.connectionId ?? me.connectionId, v: more.v ?? 1, assignmentId, event, issuedAtMs: more.issuedAtMs ?? Date.now() };
        return { ...body, signature: await (more.key ?? k).sign(statement.power(actor, body)) };
      };
      const power = async (body: unknown, who = userId) => (await http("/executor/power", body, who)).status;
      const phone = async (runId: string, who = userId) => {
        const { status, json } = await http("/runs/" + runId, undefined, who);
        expect([status, json?.error]).toEqual([200, null]);
        return { host: json.executionHost, asleep: json.computerAsleep };
      };

      const one = await claim();
      expect(await report(one.assignmentId, 1)).toBe(200);
      // Switch OFF: no route, no field.
      expect(await power(await signed(one.assignmentId, "sleep"))).toBe(404);
      expect((await phone(one.runId)).asleep).toBeUndefined();

      vi.stubEnv("COMPUTER_SLEEP_EVENTS", "true");
      expect(await phone(one.runId)).toEqual({ host: "computer", asleep: undefined });
      // Not signed by this computer's key, another connection, another person, too old, an unknown version, a wake without a sleep.
      expect(await power(await signed(one.assignmentId, "sleep", { key: await keypair() }))).toBe(409);
      expect(await power(await signed(one.assignmentId, "sleep", { connectionId: randomUUID() }))).toBe(409);
      expect(await power(await signed(one.assignmentId, "sleep"), strangerId)).toBe(409);
      expect(await power(await signed(one.assignmentId, "sleep", { issuedAtMs: Date.now() - 60_000 }))).toBe(409);
      expect(await power(await signed(one.assignmentId, "sleep", { v: 2 }))).toBe(409);
      expect(await power(await signed(one.assignmentId, "wake"))).toBe(409);
      expect((await phone(one.runId)).host).toBe("computer");

      const sleep = await signed(one.assignmentId, "sleep");
      expect(await power(sleep)).toBe(200);
      expect(await power(sleep)).toBe(200); // the same words again change nothing
      const seen = await phone(one.runId);
      expect(seen).toEqual({ host: "unknown", asleep: { runId: one.runId, stepId: one.stepId, startedAt: one.attempt.toISOString(),
        computer: me.computerId.slice(-12), since: expect.any(String) } });
      expect(Math.abs(Date.parse(seen.asleep.since) - Date.now())).toBeLessThan(10_000);
      expect((await phone(one.runId, strangerId)).asleep).toBeUndefined();
      expect(await db.activityLog.count({ where: { tenantId, action: "executor.sleep" } })).toBe(1);
      // Nothing is dispatched to it, and the lease does not come back.
      expect(await dispatchEffect(actor, one.assignmentId)).toBeNull();
      expect(await report(one.assignmentId, 2)).toBe(409);

      expect(await power(await signed(one.assignmentId, "wake"))).toBe(200);
      expect(await phone(one.runId)).toEqual({ host: "unknown", asleep: undefined });
      expect(await report(one.assignmentId, 2)).toBe(409);
      expect(await dispatchEffect(actor, one.assignmentId)).toBeNull();
      // A sleep that arrives late, with an older time than the wake, or for a lease that is over: refused.
      expect(await power(await signed(one.assignmentId, "sleep"))).toBe(409);

      // An effect was dispatched before the sleep: it stays unknown, only the display changes.
      const two = await claim();
      expect(await report(two.assignmentId, 1)).toBe(200);
      expect(await dispatchEffect(actor, two.assignmentId)).toBeTruthy();
      expect(await power(await signed(two.assignmentId, "sleep"))).toBe(200);
      expect(await phone(two.runId)).toMatchObject({ host: "unknown", asleep: { runId: two.runId } });
      expect(await db.executionEffect.findFirst({ where: { tenantId, assignmentId: two.assignmentId } })).toMatchObject({ settledAt: null });
      // Its wake was lost, but the computer took other work: it is not asleep.
      const three = await claim();
      expect(await report(three.assignmentId, 1)).toBe(200);
      expect((await phone(two.runId)).asleep).toBeUndefined();
      // The run ended: nothing is said about the computer.
      expect(await power(await signed(three.assignmentId, "sleep"))).toBe(200);
      expect((await phone(three.runId)).asleep).toBeTruthy();
      await db.executorCredential.updateMany({ where: { tenantId, computerId: me.computerId }, data: { revokedAt: new Date() } });
      expect((await phone(three.runId)).asleep).toBeUndefined(); // revoked, not asleep
      await db.run.update({ where: { id: three.runId }, data: { status: "FAILED", completedAt: new Date() } });
      expect((await phone(three.runId)).asleep).toBeUndefined();

      // The same with the real desktop client, where DESKTOP_TEST_BINARY names the compiled Rust test program of the
      // desktop repo (see computer-whole-path.db.test.ts): it falls asleep while it waits for the phone.
      if (!process.env.DESKTOP_TEST_BINARY) return;
      const folder = mkdtempSync(join(tmpdir(), "sleep-"));
      try {
        await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "write", order: 0, config: { executionHost: "computer" } }] } });
        const four = await start({ kind: "computer.effect", v: 2, app: "com.apple.Notes", op: "type", approvalId: null, actionHash: null, x: null, y: null, value: "hello", pngSha256: null });
        writeFileSync(join(folder, "given.json"), JSON.stringify({ url: base, token: `${tenantId}:${userId}`, ip: "127.0.0.1", handle: "none", ...actor, phone: {} }));
        let ended: { code: unknown; log: string } | undefined;
        execFile(process.env.DESKTOP_TEST_BINARY, ["sleep_with_the_real_platform", "--ignored", "--nocapture"],
          { env: { PATH: process.env.PATH, HOME: folder, TMPDIR: folder, BRAAVO_WHOLE_PATH: folder }, timeout: 90_000 },
          (error, stdout, stderr) => { ended = { code: error ? error.code ?? "killed" : 0, log: stdout + stderr }; });
        const told = (name: string) => vi.waitFor(() => { if (!existsSync(join(folder, name))) throw new Error(`no ${name}: ${ended?.log ?? "still running"}`); }, { timeout: 40_000, interval: 100 });
        await vi.waitFor(async () => expect(await phone(four.runId)).toEqual({ host: "computer", asleep: undefined }), { timeout: 40_000, interval: 200 });
        writeFileSync(join(folder, "sleep"), "");
        await told("asleep");
        expect(await phone(four.runId)).toEqual({ host: "unknown", asleep: { runId: four.runId, stepId: four.stepId, startedAt: four.attempt.toISOString(),
          computer: expect.stringMatching(/^[a-f0-9]{12}$/), since: expect.any(String) } });
        const { id } = await db.executionAssignment.findFirstOrThrow({ where: { tenantId, runId: four.runId }, select: { id: true } });
        expect(await dispatchEffect(actor, id)).toBeNull();
        writeFileSync(join(folder, "wake"), "");
        await told("awake");
        expect(await phone(four.runId)).toEqual({ host: "unknown", asleep: undefined });
        expect(await dispatchEffect(actor, id)).toBeNull();
        await vi.waitFor(() => expect(ended).toBeDefined(), { timeout: 20_000 });
        expect(ended!.code, ended!.log).toBe(0);
        expect(ended!.log).toContain("1 passed");
      } finally { rmSync(folder, { recursive: true, force: true }); }
    } finally {
      server.close();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  }, 150_000);
});
