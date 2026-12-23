/**
 * KOD-10 / KOD-11: the whole path of a reserved client call with every switch on. The real `braavo code` command and the
 * daemon's goal runner (the CLI source named by BRAAVO_CLI_DIR) reserve their calls at the real routes over HTTP, with the
 * database store (owner, and the restricted aicos_app role). The provider is scripted inside the CLI process: nothing real
 * is reached and nothing is spent. Provider keys are random and live in a throwaway home, never in an OS credential store.
 *
 * CI checks the CLI out at a pinned commit. A checkout from before the client half has no src/daemon/spend-holds.ts: the
 * file then skips until the pin moves. Without any checkout the required run fails, as in code-completion-cli.db.test.ts.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dbTestsRequired, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const cli = process.env.BRAAVO_CLI_DIR;
if (dbTestsRequired && !cli) {
  throw new Error("BRAAVO_CLI_DIR is unset while CI=true/REQUIRE_DB_TESTS=1: the CLI-to-platform test must run in CI, not skip.");
}
const hasClient = Boolean(cli) && existsSync(join(cli!, "src/daemon/spend-holds.ts"));

bindEnvToTestDb();

const MODEL = "deepseek-chat";
const ON = { BRAAVO_SPEND_HOLDS: "1", BRAAVO_USAGE_REPORTS: "1" };
/** Loaded before the command: an isolated home, file keys, and a scripted provider. The platform is reached for real. */
const PRELOAD = `
const fs = require("node:fs"); const os = require("node:os"); const { join } = require("node:path");
os.homedir = () => process.env.TEST_HOME;
Object.defineProperty(process, "platform", { value: "linux" });
const real = globalThis.fetch; let turn = 0;
const file = name => join(process.env.TEST_HOME, name);
globalThis.fetch = async (url, init = {}) => {
  const at = new URL(url);
  if (at.hostname === "127.0.0.1") return real(url, init);
  if (at.host !== "api.deepseek.com") throw new Error("Unexpected request");
  const body = JSON.parse(init.body); const reviewer = body.max_tokens === 400;
  fs.appendFileSync(file("provider.log"), (reviewer ? "reviewer" : "coder") + "\\n");
  if (process.env.TEST_WAIT) while (!fs.existsSync(file("go"))) await new Promise(r => setTimeout(r, 25));
  const delta = reviewer ? { content: '{"verdict":"ok","reason":"fine"}' } : turn++ ? { content: "Done." }
    : { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "one\\n" }) } }] };
  return new Response(["data: " + JSON.stringify({ choices: [{ delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }),
    "data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 2000, completion_tokens: 500 } }), "data: [DONE]", ""].join("\\n\\n"),
    { status: 200, headers: { "Content-Type": "text/event-stream" } });
};
`;

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL || !hasClient)("KOD-10/KOD-11: CLI calls reserved on the platform", () => {
  it("reserves coder, reviewer and goal calls, counts each once, and keeps a second client inside the budget", async () => {
    const signing = randomUUID();
    vi.stubEnv("JWT_SECRET", signing);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { sessionHoldRouter } = await import("../../modules/spend-cap/session-hold-router");
    const { usageReportRouter } = await import("../../modules/spend-cap/usage-report-router");
    const { settledMicros } = await import("../../modules/spend-cap/route-policy");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");

    // The mounts of src/index.ts, in its order.
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/v1/spend/session-holds", sessionHoldRouter);
    app.use("/api/v1/spend", usageReportRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const db = makeClient();
    const tenants: string[] = [];
    const base = realpathSync(mkdtempSync(join(tmpdir(), "kod10-")));
    const preload = join(base, "isolated.cjs");
    writeFileSync(preload, PRELOAD);
    // On Linux a coding run only starts with an OS sandbox on the PATH. This run executes no command or hook, so an empty
    // placeholder is enough; the sandbox itself is tested in the CLI's own CI.
    const bin = join(base, "bin");
    mkdirSync(bin); writeFileSync(join(bin, "bwrap"), "");
    try {
      await once(server, "listening");
      const apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
      const { tenantId, companyId } = await seedTenant(db, "kod10-cli");
      tenants.push(tenantId);
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid", emailVerifiedAt: new Date() } });
      const cfg = { apiUrl, token: jwt.sign({ tenantId, userId, role: "OWNER" }, signing), defaultCompany: companyId };
      const budget = (usd: number | null) => db.tenant.update({ where: { id: tenantId }, data: { monthlyBudgetUsd: usd } });
      const holds = () => db.spendSessionHold.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } });

      /** One computer: its own home with keys, settings and a project. */
      const computer = (name: string) => {
        const home = join(base, name); const config = join(home, ".braavo");
        mkdirSync(join(home, "project"), { recursive: true }); mkdirSync(config, { mode: 0o700 });
        writeFileSync(join(config, "config.json"), JSON.stringify(cfg), { mode: 0o600 });
        writeFileSync(join(config, "keys.json"), JSON.stringify({ deepseek: randomUUID() }), { mode: 0o600 });
        const code = (env: Record<string, string>, extra: string[] = []) => new Promise<{ failed: boolean; output: string }>(resolve => {
          const tsx = createRequire(import.meta.url).resolve("tsx");
          execFile(process.execPath, ["--import", tsx, "--require", preload, join(cli!, "src/braavo.ts"), "code", "Write the file", "--model", "DEEPSEEK/" + MODEL,
            "--dir", "project", "--yes", ...extra], { cwd: home, timeout: 60_000,
            env: { PATH: bin + ":" + process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", TEST_HOME: home, BRAAVO_NO_KEYCHAIN: "1", ...env } },
          (error, stdout, stderr) => resolve({ failed: error !== null, output: stdout + stderr }));
        });
        return { code, wrote: () => existsSync(join(home, "project", "a.txt")), go: () => writeFileSync(join(home, "go"), ""),
          asked: () => (existsSync(join(home, "provider.log")) ? readFileSync(join(home, "provider.log"), "utf8").trim().split("\n") : []) };
      };

      // Client switch off: nothing is reserved, although the platform has a budget.
      await budget(5);
      const plain = computer("plain");
      const before = await plain.code({});
      expect(before.failed, before.output).toBe(false);
      expect([plain.asked(), plain.wrote(), await holds()]).toEqual([["coder", "coder"], true, []]);

      // KOD-10: the coder's and the reviewer's calls draw on one budget, and a reported call is counted once.
      const laptop = computer("laptop");
      const run = await laptop.code(ON, ["--review-model", "DEEPSEEK/" + MODEL]);
      expect(run.failed, run.output).toBe(false);
      expect([laptop.asked(), laptop.wrote()]).toEqual([["coder", "reviewer", "coder"], true]);
      const each = settledMicros(MODEL, 2000, 500)!;
      const first = await holds();
      expect(first.map(h => [h.sessionKind, h.state, h.companyId, h.userId, h.actual])).toEqual(Array(3).fill(["code", "settled", companyId, userId, each]));
      expect(new Set(first.map(h => h.sessionId)).size).toBe(1);
      expect(first[1].maximum).toBeLessThan(first[0].maximum); // the reviewer may write 400 tokens, the coder 16,000
      const reports = await db.usageReport.findMany({ where: { tenantId } });
      expect(reports.map(r => r.callId).sort()).toEqual(first.map(h => h.callId).sort());
      const { clientUsage } = await import("../../lib/usage-report-store");
      const { tenantTx } = await import("../../lib/db");
      const { runWithTenant } = await import("../../lib/tenant-context");
      const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const spent = () => runWithTenant(tenantId, () => tenantTx(tx => clientUsage(tx, tenantId, { companyId, projectId: "", agentId: "", runId: "" }, month)));
      expect(JSON.stringify(await spent(), (_k, v) => (typeof v === "bigint" ? String(v) : v))).toContain(String(each * 3n));

      // Two clients side by side: while the first one's call runs, the second does not get the same room.
      const slow = computer("slow");
      const running = slow.code({ ...ON, TEST_WAIT: "1" });
      await vi.waitFor(async () => expect((await holds()).filter(h => h.state === "open")).toHaveLength(1), { timeout: 30_000, interval: 50 });
      const open = (await holds()).find(h => h.state === "open")!;
      const taken = each * 3n + open.maximum;
      const cents = Number((taken + 9_999n) / 10_000n);
      expect(BigInt(cents) * 10_000n - taken).toBeLessThan(open.maximum); // no room for a second one
      await budget(cents / 100);
      const second = computer("second");
      const refused = await second.code(ON);
      expect(refused.failed).toBe(true);
      expect(refused.output).toContain("The budget on the platform does not cover this call. It was not sent.");
      expect([second.asked(), second.wrote()]).toEqual([[], false]);

      // KOD-11: a goal step of the daemon meets the same budget. It waits without a cost, and runs when there is room.
      const load = (name: string) => import(/* @vite-ignore */ join(cli!, "src/daemon", name));
      const { DaemonStore } = await load("store.ts");
      const { runTask } = await load("tasks.ts");
      const { daemonHolds } = await load("spend-holds.ts");
      const store = new DaemonStore(":memory:");
      const local = store.createCompany({ name: "Example" }).id;
      const agent = store.createAgent({ companyId: local, name: "Worker", role: "ceo", provider: "DEEPSEEK", model: MODEL }).id;
      const link = { platformCompanyId: companyId, apiUrl, owner: tenantId + ":" + userId };
      const gate = daemonHolds(() => cfg, () => link, { env: ON })(local);
      const send = vi.fn(async () => new Response(["data: " + JSON.stringify({ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] }),
        "data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 2000, completion_tokens: 500 } }), "data: [DONE]", ""].join("\n\n"), { status: 200 }));
      const step = () => {
        const task = store.createTask({ companyId: local, createdBy: agent, assigneeAgentId: agent, title: "Write", origin: "goal" });
        return runTask(store, task.id, { keys: { get: () => randomUUID() }, gate, checkGoal: () => undefined, fetchImpl: send });
      };
      // Leave room for less than the step's own worst case (4,096 tokens).
      await budget(Math.floor(Number(taken) / 10_000) / 100);
      expect(await step()).toMatchObject({ outcome: "stopped_budget", note: "The budget on the platform does not cover this call. It was not sent." });
      expect([send.mock.calls.length, store.costEvents(local)]).toEqual([0, []]);
      await budget(5);
      slow.go();
      expect((await running).failed).toBe(false);
      expect(await step()).toMatchObject({ outcome: "done" });
      expect(store.costEvents(local)).toHaveLength(1);
      store.close();

      const last = await holds();
      expect(last.map(h => h.state)).toEqual(Array(6).fill("settled")); // three, the slow client's two, the goal step
      expect(last.reduce((sum, h) => sum + h.actual!, 0n)).toBe(each * 6n);

      // Platform switch off: the client asks, gets no route, and works as before.
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      const dark = computer("dark");
      const off = await dark.code(ON);
      expect([off.failed, dark.wrote(), (await holds()).length], off.output).toEqual([false, true, 6]);
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
      rmSync(base, { recursive: true, force: true });
    }
  }, 240_000);
});
