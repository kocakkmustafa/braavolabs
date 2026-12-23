/**
 * EK2-08: run, record, compare with both switches on. The real CLI (its source, from the checkout named by
 * BRAAVO_CLI_DIR) meters two coding runs and compares them; the real platform routes answer over HTTP with the
 * database store (owner, and the restricted aicos_app role). The model provider is scripted, nothing is spent.
 *
 * Same CLI pin and skip rule as code-completion-cli.db.test.ts.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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

bindEnvToTestDb();

type Config = { apiUrl: string; token: string; defaultCompany: string; allowCustomHost: true };
type Checked = { record: unknown; reason: string | null; unbilledCalls: number };

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL || !cli)("EK2-08: a coding run's account, from the CLI to the platform database and back", () => {
  it("proves task, models and cost only while the stored reports are exactly the run", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const load = (name: string) => import(/* @vite-ignore */ join(cli!, "src/daemon", name));
    const { startRun, checkRuns } = await load("code-accounts.ts");
    const { compareRuns } = await load("compare-runs.ts");
    const { turnJournal } = await load("turn-rewind.ts");
    const { prepareCall } = await load("provider.ts");
    const { usageReportRouter } = await import("../../modules/spend-cap/usage-report-router");
    const { settledMicros } = await import("../../modules/spend-cap/route-policy");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");

    // The mount of src/index.ts.
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/v1/spend", usageReportRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const db = makeClient();
    const tenants: string[] = [];
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ek208-")));
    const env = { BRAAVO_USAGE_REPORTS: "1" };
    try {
      await once(server, "listening");
      const apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
      const { tenantId, companyId } = await seedTenant(db, "ek208-cli");
      const foreign = await seedTenant(db, "ek208-cli-other");
      tenants.push(tenantId, foreign.tenantId);
      const signIn = async (tenant: string, company: string, role: "OWNER" | "MEMBER" = "OWNER"): Promise<Config> => {
        const userId = randomUUID();
        await db.user.create({ data: { id: userId, tenantId: tenant, role, email: userId + "@example.invalid", emailVerifiedAt: new Date() } });
        return { apiUrl, token: jwt.sign({ tenantId: tenant, userId, role }, key), defaultCompany: company, allowCustomHost: true };
      };
      const owner = await signIn(tenantId, companyId);
      let cfg = owner;

      const configDir = join(base, "home");
      const journals = join(base, "checkpoints");
      /** One coding run: real provider calls (scripted answers), one checkpointed edit, then the reports go out. */
      const run = async (task: string, calls: Array<{ model: string; usage?: [number, number]; status?: number }>, on: NodeJS.ProcessEnv = env) => {
        const id = randomUUID();
        const root = join(base, id);
        mkdirSync(root);
        const account = startRun(configDir, id, task, () => cfg, { env: on });
        for (const { model, usage, status } of calls) {
          const frames = [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
            ...(usage ? [{ choices: [], usage: { prompt_tokens: usage[0], completion_tokens: usage[1] } }] : [])];
          const fetchImpl = async () => status ? new Response("{}", { status })
            : new Response(frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200 });
          const call = prepareCall({ provider: "DEEPSEEK", model }, { keys: { get: () => randomUUID() }, fetchImpl, ...(account ? { usage: account.sink } : {}) });
          try { for await (const _ of call.stream({ messages: [{ role: "user", content: task }] }, new AbortController().signal)) { /* read to its end */ } }
          catch (error) { if (!status) throw error; }
        }
        turnJournal(root, journals, id).apply({ path: "f", before: null, after: id, diff: "" });
        const sent = await account?.finish(new AbortController().signal, true);
        return { id, root, sent };
      };
      type Run = Awaited<ReturnType<typeof run>>;
      const compare = async (a: Run, b: Run) => {
        const checked = await checkRuns(configDir, [a.id, b.id], () => cfg, { env }) as [Checked, Checked];
        const { accounting } = compareRuns(journals, a.id, a.root, b.id, b.root,
          { left: checked[0].record, right: checked[1].record, proven: checked.every(c => c.reason === null) });
        return { accounting, reasons: checked.map(c => c.reason), unbilled: checked.map(c => c.unbilledCalls) };
      };
      const rows = () => db.usageReport.findMany({ where: { tenantId }, orderBy: { callId: "asc" } });
      const price = (input: number, output: number) => settledMicros("deepseek-chat", input, output)!;
      const chat = "deepseek-chat";

      // Switch off on this computer: nothing recorded, nothing sent.
      const dark = await run("Fix the parser", [{ model: chat, usage: [1000, 200] }], {});
      expect(dark.sent).toBeUndefined();
      expect(await rows()).toEqual([]);

      const a = await run("Fix the parser", [{ model: chat, usage: [1000, 200] }, { model: chat, usage: [3000, 50] }, { model: chat, status: 401 }]);
      const b = await run("Fix the parser", [{ model: chat, usage: [900000, 70000] }]);
      expect([a.sent, b.sent]).toEqual([{ reported: 2, notReported: 0 }, { reported: 1, notReported: 0 }]);
      const costA = price(1000, 200) + price(3000, 50);
      const costB = price(900000, 70000);
      expect(await compare(a, b)).toMatchObject({ reasons: [null, null], unbilled: [1, 0], accounting: {
        source: "platform", sameTask: true, sameModels: true, costDeltaMicroUsd: (costB - costA).toString(),
        left: { calls: 2, costMicroUsd: costA.toString() }, right: { calls: 1, costMicroUsd: costB.toString() } } });
      const stored = await rows();
      expect(stored).toHaveLength(3);
      expect(stored.every(r => r.companyId === companyId && new RegExp(`^r1\\.(${a.id}|${b.id})\\.[a-f0-9]{32}\\.`).test(r.callId))).toBe(true);
      expect(JSON.stringify(stored, (_k, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("parser");
      expect(await compare(dark, a)).toMatchObject({ reasons: ["no-record", null], accounting: { source: "caller-supplied", sameTask: null } });

      // Another task and an unpriced model: identity proven, cost unknown until an administrator states it.
      const c = await run("Write the docs", [{ model: "deepseek-v9-preview", usage: [10, 5] }, { model: "deepseek-v9-preview", usage: [20, 5] }]);
      expect(await compare(a, c)).toMatchObject({ reasons: [null, null], accounting: { source: "platform", sameTask: false, sameModels: false,
        costDeltaMicroUsd: null, right: { calls: 2, unknownCostCalls: 2, costMicroUsd: null } } });
      for (const { callId } of (await rows()).filter(r => r.callId.startsWith(`r1.${c.id}.`))) {
        const settled = await fetch(`${apiUrl}/spend/usage-reports/${encodeURIComponent(callId)}/settlement`, { method: "POST",
          headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ version: "usage-report-settlement.v1", costMicros: "77", reason: "read from the provider bill" }) });
        expect(settled.status).toBe(201);
      }
      expect(await compare(a, c)).toMatchObject({ reasons: [null, null], accounting: { right: { unknownCostCalls: 0, costMicroUsd: "154" } } });
      // An answer without final counts may have been cut: reported, but never proven.
      const open = await run("Write the docs", [{ model: chat }]);
      expect(open.sent).toEqual({ reported: 1, notReported: 0 });
      expect(await compare(a, open)).toMatchObject({ reasons: [null, "not-finished"], accounting: { source: "caller-supplied" } });

      // Another account, also of the same tenant, proves nothing; nor does a signed-out computer.
      for (const other of [await signIn(tenantId, companyId), await signIn(foreign.tenantId, foreign.companyId), { ...owner, token: "" }]) {
        cfg = other;
        expect((await compare(a, b)).reasons).toEqual(["signed-out", "signed-out"]);
      }

      // A member of the company proves their own runs, and no longer once they left it.
      const member = await signIn(tenantId, companyId, "MEMBER");
      const { userId } = jwt.decode(member.token) as { userId: string };
      const seat = await db.companyMember.create({ data: { tenantId, companyId, userId } });
      await db.memberProviderKey.create({ data: { tenantId, membershipId: seat.id, provider: "DEEPSEEK", ciphertext: "v4:synthetic" } });
      cfg = member;
      const m = await run("Fix the parser", [{ model: chat, usage: [1000, 200] }]);
      expect(m.sent).toEqual({ reported: 1, notReported: 0 });
      expect((await compare(m, a)).reasons).toEqual([null, "signed-out"]);
      await db.companyMember.delete({ where: { id: seat.id } });
      expect((await compare(m, a)).reasons[0]).toBe("unreadable");
      cfg = owner;

      // The platform switch is off: the run ends as usual, its reports wait, and go out at the next comparison.
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      const late = await run("Fix the parser", [{ model: chat, usage: [1000, 200] }]);
      expect(late.sent).toEqual({ reported: 0, notReported: 1 });
      expect((await compare(late, a)).reasons).toEqual(["not-reported", "unreadable"]);
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      expect((await compare(late, a)).reasons).toEqual([null, null]);

      // The platform holds a call of this run that this computer does not know.
      const known = (await rows()).find(r => r.callId.startsWith(`r1.${b.id}.`))!;
      const extra = await fetch(`${apiUrl}/spend/usage-reports`, { method: "POST",
        headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ version: "client-usage-report.v1", callId: known.callId.slice(0, -36) + randomUUID(), route: "tenant-key",
          provider: "DEEPSEEK", model: chat, inputTokens: 1, outputTokens: 1, reportedAt: new Date().toISOString(), scope: { companyId } }) });
      expect(extra.status).toBe(201);
      expect(await compare(a, b)).toMatchObject({ reasons: [null, "mismatch"], accounting: { source: "caller-supplied" } });
      expect(await db.usageReport.count({ where: { tenantId: foreign.tenantId } })).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
      rmSync(base, { recursive: true, force: true });
    }
  }, 120_000);
});
