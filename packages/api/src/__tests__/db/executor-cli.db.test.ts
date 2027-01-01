/**
 * EK2-04, DGR-04: one ssh or docker command, from the terminal's ask through the phone's answer to the run, with every
 * switch ON. The real CLI (its source, from the checkout named by BRAAVO_CLI_DIR) enrols a computer, pairs the phone in
 * its owner session, asks through its own local daemon and runs the step; the real platform routes answer over HTTP with
 * the database store (owner, and the restricted aicos_app role). The phone is synthetic but signs really and uses the
 * phone's own routes. Only the last program is replaced: ssh and the Docker daemon are counters here. The dispatch key
 * and every credential are made in this test and stay in memory.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signedApproval } from "@braavo/core";
import { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import * as protocol from "../../../../braavo-core/src/device-pairing";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { enrollmentInput } from "../../modules/device-pairing/contract";
import { fingerprint, possessionInput } from "../../modules/device-pairing/delegation-contract";
import { bindEnvToTestDb, dbTestsRequired, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const cli = process.env.BRAAVO_CLI_DIR;
if (dbTestsRequired && !cli) {
  throw new Error("BRAAVO_CLI_DIR is unset while CI=true/REQUIRE_DB_TESTS=1: the CLI-to-platform test must run in CI, not skip.");
}
bindEnvToTestDb();

// The CLI opens an owner session only for the official address. Nothing goes there: `reach` sends every request to the
// server of this test.
const official = "https://braavolabs.com/api/v1";
const steps = {
  ssh: { kind: "computer.remote-exec", remote: "ssh", target: "deploy@build.example", operations: ["uptime -p"], command: "ssh deploy@build.example uptime -p" },
  docker: { kind: "computer.remote-exec", remote: "docker", target: "web", operations: ["docker exec web ls /app"], command: "docker exec web ls /app" },
};
const cases = [
  ["runs an ssh command once after the phone's yes", "ssh", "yes"],
  ["runs a command in a container once after the phone's yes", "docker", "yes"],
  ["runs nothing after the phone's no", "ssh", "no"],
  ["asks nobody and runs nothing while the phone link is down", "ssh", "down"],
] as const;

describe.skipIf(!hasTestDb || !process.env.TEST_PAIRING_DATABASE_URL || !process.env.TEST_REDIS_URL || !cli)("the real CLI, the platform and a phone", () => {
it.each(cases)("%s", async (_name, remote, answer) => {
  vi.resetModules(); // the pairing authority is set once per server process
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  for (const key of ["EXACT_ACTION_APPROVAL", "PAIRING_PASSWORD_SESSIONS", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS",
    "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS"]) vi.stubEnv(key, "true");
  const dispatchKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  vi.stubEnv("EXECUTOR_DISPATCH_KEY", Buffer.from(await crypto.subtle.exportKey("pkcs8", dispatchKey.privateKey)).toString("base64url"));
  vi.stubEnv("EXECUTOR_DISPATCH_KID", "whole-path");
  const pins = { "whole-path": Buffer.from(await crypto.subtle.exportKey("raw", dispatchKey.publicKey)).toString("hex") };

  const load = (name: string) => import(/* @vite-ignore */ join(cli!, "src", name));
  const { executorCommand } = await load("daemon/executor-command.ts");
  const { daemonGrantAsk } = await load("daemon/executor-ask.ts");
  const { Daemon } = await load("daemon/server.ts");
  const { DaemonStore } = await load("daemon/store.ts");
  const { daemonPaths, ensureToken, writeState } = await load("daemon/lifecycle.ts");
  const { createOwnerSession } = await load("forge/relay-owner.ts");

  const { redis } = await import("../../lib/redis");
  const { errorHandler } = await import("../../middleware/error");
  const { hashPassword } = await import("../../modules/auth/password-hash");
  const auth = await import("../../modules/auth/pairing-sessions");
  const { authRouter } = await import("../../modules/auth/auth.router");
  const { userRouter } = await import("../../modules/user/user.router");
  const { pairingRouter } = await import("../../modules/device-pairing/router");
  const { capturePairingHandle } = await import("../../modules/device-pairing/handle");
  const { approvalRouter } = await import("../../modules/approval/router");
  const { configurePairedApprovals } = await import("../../modules/approval/paired-approval");
  const { executorRouter } = await import("../../modules/run/executor.router");
  const { runStepOnComputer } = await import("../../modules/run/executor-worker");
  const { createRedisRegistryStore } = await import("../../modules/relay/registry-store");
  const { configureCredentialExecutor } = await import("../../lib/device-credential-store");
  const { pairedOutbox } = await import("../../lib/paired-outbox");
  const { changeWorkSession, joinWorkSession } = await import("../../lib/work-session");

  const db = makeClient();
  const pairing = new PrismaClient({ datasourceUrl: process.env.TEST_PAIRING_DATABASE_URL,
    transactionOptions: { maxWait: 20_000, timeout: 30_000 } });
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "ek204");
  const ip = `2001:db8::${tenantId.slice(0, 8).replace(/(.{4})/, "$1:")}`;

  // The mounts of src/index.ts.
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(capturePairingHandle);
  app.use(express.json());
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/users", userRouter);
  app.use("/api/v1/device-pairing/v1", pairingRouter(protocol, (action) => db.$transaction(action)));
  app.use("/api/v1/approvals", approvalRouter);
  app.use("/api/v1/executor/v1", executorRouter());
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "ek204-")));
  const stop = new AbortController();
  let localDaemon: { close(): Promise<void> } | undefined;
  let store: { close(): void } | undefined;
  try {
    await once(server, "listening");
    const local = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
    const reach = async (url: string | URL | Request, init: RequestInit = {}) => {
      if (!String(url).startsWith(official + "/")) throw new Error("another address was asked");
      const headers = new Headers(init.headers);
      headers.set("X-Forwarded-Proto", "https");
      headers.set("X-Forwarded-For", ip);
      const r = await fetch(local + String(url).slice(official.length), { ...init, headers });
      return new Response(r.status === 204 ? null : await r.arrayBuffer(), { status: r.status, headers: r.headers });
    };
    const userId = randomUUID(), account = { tenantId, userId }, password = randomUUID();
    await db.user.create({ data: { tenantId, id: userId, role: "ADMIN", email: userId + "@example.invalid",
      emailVerifiedAt: new Date(), passwordHash: await hashPassword(password, 4) } });
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    const cfg = { apiUrl: official, token: jwt.sign({ tenantId, userId, role: "ADMIN" }, process.env.JWT_SECRET!) };
    auth.configurePairingSessions((action) => db.$transaction(action));
    const transaction: AuthorityTransaction = (work) => pairing.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return work(tx);
    });
    configureCredentialExecutor(transaction);
    configurePairedApprovals(pairedOutbox(transaction));

    // The phone: its own session, its own key, its own routes.
    const phoneCall = async (path: string, handle: string, body: unknown, more: Record<string, string> = {}) => {
      const r = await reach(official + path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json",
        Authorization: "Bearer " + cfg.token, ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}), ...more } });
      const text = await r.text();
      return { status: r.status, body: text.startsWith("{") ? JSON.parse(text) : null };
    };
    const opened = await phoneCall("/auth/pairing-session", "", { side: "phone", password });
    expect(opened.status).toBe(201);
    const phone = opened.body.handle as string;
    const phoneKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", phoneKey.publicKey)).toString("hex");
    const sign = async (message: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
      phoneKey.privateKey, new TextEncoder().encode(message))).toString("base64url");
    const device = { deviceId: randomUUID(), keyId: randomUUID() };
    const pair = async (path: string, body: unknown) => {
      const r = await phoneCall("/device-pairing/v1/" + path, phone, body);
      expect(r.status, path).toBe(200);
      return r.body as Record<string, string>;
    };

    // The person at the computer answers the CLI's own questions, one after the other.
    const relaySessionId = randomUUID();
    await createRedisRegistryStore(redis as never).save({ ...account, sessionId: relaySessionId, surface: "cli",
      status: "active", createdAt: new Date().toISOString(), sequence: { events: 0, commands: 0 } }, "create");
    let qrText = "", challengeHash = "", paired: () => void;
    const ready = new Promise<void>(resolve => { paired = resolve; });
    const person = async (signal: AbortSignal, screen: string): Promise<string> => {
      if (screen.split("\n").at(-1) === "PAIR / LINK / LIST / CANCEL") return "PAIR"; // a sentence may stand above the choices
      const qr = /BRAAVO-PAIR\|1\|[a-f0-9]{64}/.exec(screen);
      if (qr) {
        qrText = qr[0];
        challengeHash = (await protocol.parsePairingQr(qrText))!.challengeHash;
        const { intentId } = await pair("delegation/begin", { ...device, publicKey, qrText });
        await pair("delegation/prove", { intentId, signature: await sign(possessionInput(intentId, challengeHash, { ...device, publicKey })) });
        return "REVIEW";
      }
      if (screen.endsWith("APPROVE / DENY / CANCEL")) return "APPROVE";
      if (screen.includes("CHECK")) {
        const { id: sessionId } = await db.pairingSession.findFirstOrThrow({ where: { ...account, side: "owner" }, select: { id: true } });
        await pair("enroll", { ...device, confirmed: true, qrText,
          signature: await sign(enrollmentInput({ ...account, sessionId }, challengeHash, device)) });
        return "CHECK";
      }
      if (screen.includes("REVOKE")) {
        paired(); // the link is open until this question is answered
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("closed")), { once: true }));
      }
      return fingerprint(publicKey);
    };
    const link = createOwnerSession(cfg, reach, undefined, person);
    link.attach(relaySessionId);
    const linked = link.open(async () => password) as Promise<boolean>;
    await Promise.race([ready, linked.then(() => { throw new Error("the phone was not paired"); })]);
    if (answer === "down") link.end(relaySessionId);

    // The local daemon holds the link, as `braavo daemon run --relay --pair-owner` does.
    const paths = daemonPaths(folder);
    store = new DaemonStore(paths.db) as { close(): void };
    const daemon = new Daemon({ store, token: ensureToken(paths), version: "test", askGrant: async (assignmentId: string, requestId: string) =>
      link.grant ? link.grant(assignmentId, requestId) : "unavailable" });
    localDaemon = daemon as { close(): Promise<void> };
    writeState(paths, { pid: process.pid, port: await daemon.listen(0), startedAt: new Date().toISOString(), version: "test" });

    // The computer: enrolled by the CLI, its key in a store in memory.
    const secrets = new Map<string, string>();
    const backend = {
      get: (service: string, name: string) => secrets.get(service + "|" + name) ?? null,
      set: (service: string, name: string, value: string) => { secrets.set(service + "|" + name, value); },
      delete: (service: string, name: string) => secrets.delete(service + "|" + name),
    };
    const lines: string[] = [], started: unknown[] = [];
    const done = async (...what: unknown[]) => {
      started.push(what);
      return { started: true, code: 0, digests: ["a".repeat(64), "b".repeat(64)], stderr: "", output: "synthetic output" };
    };
    const command = (args: string[]) => executorCommand({ cfg, configDir: folder, args, yes: true, print: (line: string) => lines.push(line),
      env: { BRAAVO_EXECUTOR: "1" }, fetchImpl: reach, backend, pins, signal: stop.signal, ask: daemonGrantAsk(paths),
      find: () => "/usr/bin/ssh", run: (bin: string, argv: string[]) => done(bin, argv),
      socket: () => "/synthetic.sock", exec: (_socket: string, container: string, argv: string[]) => done(container, argv) }) as Promise<number>;
    expect(await command(["enroll"])).toBe(0);

    // The step waits for a computer, as in production.
    const step = steps[remote];
    const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, account, companyId));
    await db.pipeline.update({ where: { id: pipelineId, company: { tenantId } }, data: { steps: [{ name: "remote", order: 0, config: { executionHost: "computer" } }] } });
    const run = await db.$transaction(async (tx) => {
      await joinWorkSession(tx, account, companyId, sessionId);
      return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId, trigger: "manual", status: "PENDING" } });
    });
    await db.run.update({ where: { id: run.id, tenantId }, data: { status: "RUNNING" } });
    const attempt = new Date();
    const { id: stepId } = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "remote", reasoning: "test",
      status: "RUNNING", startedAt: attempt, input: step } });
    const worked = runStepOnComputer({ ...account, runId: run.id, stepId, attempt }, { claimMs: 40_000, settleMs: answer === "yes" ? 60_000 : 25_000, pollMs: 100 });
    const ran = command(["run", run.id, (remote === "ssh" ? "ssh:" : "docker-exec:") + step.target]);
    const asked = () => db.pairedApproval.findMany({ where: { tenantId, runId: { startsWith: "pex_" } }, select: { approvalId: true } });
    const consumed = async () => (await db.$queryRaw<{ id: string }[]>`SELECT approval_id AS id FROM execution_grant_consumptions
      WHERE tenant_id = ${tenantId}`).map(r => r.id);

    if (answer === "down") {
      await vi.waitFor(() => expect(lines.join("\n")).toContain("Your phone was not asked"), { timeout: 45_000, interval: 100 });
      await new Promise(resolve => setTimeout(resolve, 7_000)); // long enough for a second ask
      expect(await asked()).toEqual([]);
    } else {
      const approvalId = await vi.waitFor(async () => {
        const [row] = await asked();
        if (!row) throw new Error("no grant asked: " + lines.join("\n"));
        return row.approvalId;
      }, { timeout: 45_000, interval: 100 });
      expect(started).toEqual([]);
      const path = `/approvals/${approvalId}/paired/`;
      const shows = { "X-Braavo-Shows": "computer.input.v1, computer.command.v1" };
      // An app from before this review learns nothing of the command.
      const old = await phoneCall(path + "review", phone, {}, { "X-Braavo-Shows": "computer.input.v1" });
      expect([old.status, old.body.error]).toEqual([426, "update_required"]);
      const review = await phoneCall(path + "review", phone, {}, shows);
      expect(review.status).toBe(200);
      expect(review.body.surface).toBe("cli");
      expect(review.body.action.input.review).toEqual({ kind: "computer.command.v1", remote: step.remote, target: step.target, command: step.command });
      const decision = answer === "yes" ? "APPROVED" : "REJECTED";
      const payload = { ...review.body.fields, decision };
      const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload, signature: await sign(signedApproval.signingInput(payload)!) };
      if (answer === "yes") expect((await phoneCall(path + "decide", phone, { decision, confirmed: true, envelope })).status).toBe(426);
      expect(started).toEqual([]);
      expect((await phoneCall(path + "decide", phone, { decision, confirmed: true, envelope }, shows)).status).toBe(200);
      if (answer === "yes") {
        expect(await ran, lines.join("\n")).toBe(0);
        expect(started).toEqual([remote === "ssh" ? ["/usr/bin/ssh", expect.arrayContaining([step.target])] : [step.target, ["ls", "/app"]]]);
        expect(await worked).toMatchObject({ status: "succeeded" });
        expect(await consumed()).toEqual([approvalId]);
        expect(await db.executionEffect.findMany({ where: { tenantId }, select: { outcome: true } })).toEqual([{ outcome: "succeeded" }]);
        // The same start again finds no step: nothing runs twice.
        const again = executorCommand({ cfg, configDir: folder, args: ["recover"], yes: true, print: () => undefined,
          env: { BRAAVO_EXECUTOR: "1" }, fetchImpl: reach, backend, pins });
        expect(await again).toBe(0);
        expect(started).toHaveLength(1);
        expect(await asked()).toHaveLength(1);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 7_000)); // several more reads and room for a second ask
      expect(await asked()).toHaveLength(1);
    }
    stop.abort();
    expect(await ran).toBe(1);
    expect(started).toEqual([]);
    expect(await consumed()).toEqual([]);
    // The computer gave the step back: it ended at once, nothing blocks its run and a later try may ask again.
    expect(await worked).toMatchObject({ status: "unknown", abandoned: true });
    expect(await db.executionEffect.count({ where: { tenantId } })).toBe(1);
    expect(await db.executionEffect.count({ where: { tenantId, settledAt: null } })).toBe(0);
    expect(lines.join("\n")).not.toContain("release");
    expect(await db.executionEffect.count({ where: { tenantId, outcome: "succeeded" } })).toBe(0);
  } finally {
    stop.abort();
    await localDaemon?.close();
    store?.close();
    server.close();
    rmSync(folder, { recursive: true, force: true });
    await db.approval.deleteMany({ where: { tenantId } });
    await dropTenants(db, [tenantId]);
    await Promise.all([pairing.$disconnect(), db.$disconnect()]);
    vi.unstubAllEnvs();
  }
}, 150_000);
});
