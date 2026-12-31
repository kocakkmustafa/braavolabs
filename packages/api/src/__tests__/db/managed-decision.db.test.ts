/**
 * ENT-11 over the whole path, with MANAGED_AGENT_DECISIONS on: an administrator gets a signed yes for one question, a
 * member and a former administrator do not. Real route, real database, a key made here. With BRAAVO_CLI_DIST the real
 * command line asks for the signature and the real daemon code accepts it.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { publicKeyB64, verifyCanonical } from "../../modules/skills-registry/signing";
import { bindEnvToTestDb, dbTestsRequired, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const CLI_DIST = process.env.BRAAVO_CLI_DIST;
if (dbTestsRequired && !CLI_DIST) {
  throw new Error("BRAAVO_CLI_DIST is unset while CI=true/REQUIRE_DB_TESTS=1: the CLI-to-platform test must run in CI, not skip.");
}

describe.skipIf(!hasTestDb)("managed agent decisions", { timeout: 180_000 }, () => {
  const secret = randomUUID() + randomUUID();
  const key = generateKeyPairSync("ed25519").privateKey;
  const pem = key.export({ type: "pkcs8", format: "pem" }).toString();
  const root = mkdtempSync(join(tmpdir(), "managed-decision-"));
  let db: ReturnType<typeof makeClient>;
  let port = 0, close = async () => {}, tenantId = "", admin = { userId: "", token: "" }, member = { userId: "", token: "" };
  const ask = () => ({ requestId: `ap_${randomUUID()}`, actionHash: createHash("sha256").update(randomUUID()).digest("hex"), challenge: randomBytes(32).toString("base64url") });
  const sign = async (token: string | null, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/approvals/managed/sign`, { method: "POST", headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json().catch(() => null) as any };
  };
  const receipts = () => db.activityLog.findMany({ where: { tenantId, action: "managed-agent.allow" }, orderBy: { createdAt: "asc" } });

  beforeAll(async () => {
    bindEnvToTestDb();
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("MANAGED_AGENT_DECISIONS", "true");
    vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", pem);
    vi.resetModules();
    db = makeClient();
    const { approvalRouter } = await import("../../modules/approval/router");
    const { userRouter } = await import("../../modules/user/user.router");
    const { errorHandler } = await import("../../middleware/error");
    const server = express().use(express.json({ limit: "1mb" })).use("/api/v1/approvals", approvalRouter).use("/api/v1/users", userRouter).use(errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
    close = () => new Promise<void>(done => server.close(() => done()));
    ({ tenantId } = await seedTenant(db, "managed-decision"));
    const person = async (role: "ADMIN" | "MEMBER") => {
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, role, email: `${randomUUID()}@example.invalid`, emailVerifiedAt: new Date() } });
      return { userId, token: jwt.sign({ tenantId, userId, role, plan: "FREE" }, secret, { algorithm: "HS256", expiresIn: "1h" }) };
    };
    admin = await person("ADMIN");
    member = await person("MEMBER");
  });

  afterAll(async () => {
    await close();
    vi.unstubAllEnvs();
    await dropTenants(db, [tenantId]);
    await db.$disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  it("signs an administrator's yes to exactly one question and keeps a receipt", async () => {
    const question = ask();
    const answer = await sign(admin.token, question);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.cache).toBe("private, no-store");
    expect(verifyCanonical(answer.body.signedDecision, answer.body.signature, publicKeyB64(key))).toBe(true);
    const { issuedAt, ...rest } = JSON.parse(answer.body.signedDecision);
    expect(rest).toEqual({ version: 1, kind: "managed-agent-decision", organization: tenantId, person: admin.userId, ...question, decision: "allow" });
    expect(Math.abs(Date.now() - Date.parse(issuedAt))).toBeLessThan(60_000);
    expect(await receipts()).toEqual([expect.objectContaining({ actor: admin.userId, resource: "managed-agent-request", resourceId: question.requestId, details: { actionHash: question.actionHash } })]);
  });

  it("refuses strangers, members, a role that was taken away, and anything but the three fields", async () => {
    const before = (await receipts()).length;
    expect((await sign(null, ask())).status).toBe(401);
    expect((await sign(member.token, ask())).status).toBe(403);
    await db.user.update({ where: { id: admin.userId, tenantId }, data: { role: "MEMBER" } });
    expect((await sign(admin.token, ask())).status).toBe(403);
    await db.user.update({ where: { id: admin.userId, tenantId }, data: { role: "ADMIN" } });
    for (const change of [{ requestId: "x" }, { actionHash: "A".repeat(64) }, { challenge: "short" }, { organization: randomUUID() }, { decision: "allow" }]) {
      expect((await sign(admin.token, { ...ask(), ...change })).status).toBe(400);
    }
    expect(await receipts()).toHaveLength(before);
  });

  it.skipIf(!CLI_DIST)("the real command line gets the signature and the real daemon goes on with it", async () => {
    const cli = join(root, "cli"), dist = join(cli, "dist"), home = join(root, "home"), work = join(root, "work");
    cpSync(CLI_DIST!, dist, { recursive: true });
    cpSync(resolve(CLI_DIST!, "../package.json"), join(cli, "package.json"));
    symlinkSync(resolve(CLI_DIST!, "../node_modules"), join(cli, "node_modules"), "junction");
    const pins = join(dist, "daemon", "skill-registry-key.js"), text = readFileSync(pins, "utf8");
    const pin = /exports\.SKILL_REGISTRY_PUBLIC_KEY = "[^"]*";/;
    expect(text).toMatch(pin);
    writeFileSync(pins, text.replace(pin, `exports.SKILL_REGISTRY_PUBLIC_KEY = ${JSON.stringify(publicKeyB64(key))};`));
    for (const dir of [join(home, ".braavo"), work, join(root, "bin")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".braavo", "managed.json"), JSON.stringify({ organization: tenantId }));
    const signIn = (token: string) => writeFileSync(join(home, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token }), { mode: 0o600 });
    signIn(member.token);
    // The agent: asks once, writes down what it was told, ends.
    const told = join(root, "told.json"), agent = join(root, "bin", "agent.cjs");
    writeFileSync(agent, `const say = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n"); let prompt;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => { const m = JSON.parse(line);
  if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") say({ id: m.id, result: { sessionId: "s1" } });
  else if (m.method === "session/prompt") { prompt = m.id; say({ id: "q1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Build it", kind: "execute", rawInput: { command: "make release" } }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); }
  else if (m.id === "q1") { require("node:fs").writeFileSync(${JSON.stringify(told)}, JSON.stringify(m.result)); say({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } }); say({ id: prompt, result: { stopReason: "end_turn" } }); }
});`);
    chmodSync(agent, 0o700);
    const driver = join(root, "daemon.cjs");
    writeFileSync(driver, `const d = p => require(${JSON.stringify(dist)} + "/daemon/" + p);
const { DaemonStore } = d("store.js"), { Daemon } = d("server.js"), { ApprovalCenter } = d("workers.js"), { runTask } = d("tasks.js"), { DEFAULT_ADAPTERS } = d("acp.js");
const { managedMode } = d("managed-decision.js"), { daemonPaths, ensureToken, writeState } = d("lifecycle.js");
(async () => {
  const store = new DaemonStore(":memory:"), paths = daemonPaths();
  const company = store.createCompany({ name: "Acme" });
  const made = store.createAgent({ companyId: company.id, name: "Builder", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini" });
  store.setWorker(made.id, { workdir: ${JSON.stringify(work)}, approvalPolicy: "ask" });
  const approvals = new ApprovalCenter(store, { managed: managedMode(process.env.HOME + "/.braavo/managed.json"), onRequest: id => console.log("ASKED " + id) });
  const daemon = new Daemon({ store, token: ensureToken(paths), version: "test", approvals });
  const port = await daemon.listen(0);
  writeState(paths, { pid: process.pid, port, startedAt: new Date().toISOString(), version: "test" });
  const adapters = { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [${JSON.stringify(agent)}] } };
  const task = store.createTask({ companyId: company.id, title: "Build", assigneeAgentId: made.id, createdBy: "user" });
  const keys = { get: () => undefined };
  await runTask(store, task.id, { keys, worker: { keys, env: { GEMINI_API_KEY: "x" }, adapters, verifiedAdapters: adapters, approvals } });
  console.log("ENDED " + JSON.stringify(store.taskEvents(task.id).filter(e => e.kind === "permission").map(e => e.data)));
})().catch(e => { console.log("FAILED " + e.stack); process.exit(1); });`);
    const preload = join(root, "local.cjs");
    writeFileSync(preload, `require("node:os").homedir = () => process.env.HOME; const f = globalThis.fetch;
globalThis.fetch = async (url, init) => { const u = new URL(url); if (u.hostname === "127.0.0.1") return f(url, init); if (u.origin !== "https://braavolabs.com") throw new Error("blocked"); const r = await f(process.env.LOCAL_API + u.pathname + u.search, init); return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } }); };`);
    const env = { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", LANG: "C", LOCAL_API: `http://127.0.0.1:${port}` };
    let log = "";
    const daemon = spawn(process.execPath, ["--require", preload, driver], { cwd: root, env });
    daemon.stdout.on("data", chunk => { log += chunk; });
    daemon.stderr.on("data", chunk => { log += chunk; });
    try {
      const line = (word: string) => vi.waitFor(() => { const found = new RegExp(`${word} (.*)\\n`).exec(log); if (!found) throw new Error(log); return found[1]; }, { timeout: 60_000, interval: 100 });
      const run = (...args: string[]) => new Promise<{ code: number; out: string }>(done => {
        execFile(process.execPath, ["--require", preload, join(dist, "braavo.js"), "company", "approve", ...args], { cwd: root, timeout: 60_000, env },
          (err, stdout, stderr) => done({ code: err ? Number(err.code ?? 1) : 0, out: stdout + stderr }));
      });
      const id = await line("ASKED");
      const before = (await receipts()).length;
      const asMember = await run(id, "--yes");
      expect(asMember.code).not.toBe(0);
      expect(asMember.out).toContain("Only an administrator of the organization can approve");
      signIn(admin.token);
      const shown = await run(id);
      expect(shown.code).not.toBe(0); // no confirmation
      expect(shown.out).toContain('command = "make release"');
      expect(shown.out).toContain('"kind":"execute"');
      expect(existsSync(told)).toBe(false);
      expect(await receipts()).toHaveLength(before);
      const done = await run(id, "--yes");
      expect(done.code, done.out).toBe(0);
      const events = JSON.parse(await line("ENDED"));
      expect(events).toEqual([expect.objectContaining({ tool: "execute", decision: "allow", source: `org:${admin.userId}`, approvalId: id })]);
      expect(JSON.parse(readFileSync(told, "utf8"))).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
      expect((await receipts()).at(-1)).toMatchObject({ actor: admin.userId, resourceId: id });
    } finally { daemon.kill(); }
  });

  it("answers 404 while the switch is off and signs nothing while its key cannot be read", async () => {
    vi.stubEnv("MANAGED_AGENT_DECISIONS", "false");
    expect((await sign(admin.token, ask())).status).toBe(404);
    vi.stubEnv("MANAGED_AGENT_DECISIONS", "true");
    vi.stubEnv("SKILL_REGISTRY_ROTATION", "damaged");
    const before = (await receipts()).length;
    const answer = await sign(admin.token, ask());
    expect(answer.status).toBe(503);
    expect(await receipts()).toHaveLength(before);
    vi.stubEnv("SKILL_REGISTRY_ROTATION", "");
  });
});
