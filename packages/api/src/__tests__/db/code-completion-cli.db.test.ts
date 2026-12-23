/**
 * KOD-09: the whole coding-completion path with every switch on. The real CLI (its source, from the checkout named by
 * BRAAVO_CLI_DIR) enrols a computer, closes a local coding session and signs the notice; the real platform routes answer
 * over HTTP with the database store (owner, and the restricted aicos_app role). Keys are made here and kept in memory:
 * the OS credential store, a model and a live server are never used.
 *
 * CI checks the CLI out at a pinned commit (.github/workflows/ci.yml). A laptop without BRAAVO_CLI_DIR skips; where the
 * database tests are required, a missing CLI fails instead.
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

const platformFlags = ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "CODING_COMPLETION_RECEIPTS"];
/** The part of the CLI's CompletionAuthority (src/daemon/code-completion.ts) this test calls itself. */
type Authority = {
  current(): { device: string; attempt: string };
  lookup(key: string): Promise<{ receipt: string } | null>;
  consumeOnce(key: string, receipt: string): Promise<unknown>;
};

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL || !cli)("KOD-09: CLI completion notice to the platform database", () => {
  it("attests a closed session, delivers it once and refuses every replay", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const flag of platformFlags) vi.stubEnv(flag, "true");
    const load = (name: string) => import(/* @vite-ignore */ join(cli!, "src/daemon", name));
    const { executorCommand, localCompletion } = await load("executor-command.ts");
    const { completionKey, notifyCompletion } = await load("code-completion.ts");
    const { closureDigest } = await load("code-completion-http.ts");
    const { codeSession } = await load("code-session.ts");
    const { userRouter } = await import("../../modules/user/user.router");
    const { executorRouter } = await import("../../modules/run/executor.router");
    const { codingCompletionRouter } = await import("../../modules/coding-completion/router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");

    // The mounts of src/index.ts.
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/v1/users", userRouter);
    app.use("/api/v1/executor/v1", executorRouter());
    app.use("/api/v1/coding-completions/v1", codingCompletionRouter());
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const db = makeClient();
    const tenants: string[] = [];
    const base = realpathSync(mkdtempSync(join(tmpdir(), "kod09-")));
    try {
      await once(server, "listening");
      const apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
      const { tenantId } = await seedTenant(db, "kod09");
      const foreign = await seedTenant(db, "kod09-other");
      tenants.push(tenantId, foreign.tenantId);
      const signIn = async (tenant: string) => {
        const userId = randomUUID();
        await db.user.create({ data: { id: userId, tenantId: tenant, role: "OWNER", email: userId + "@example.invalid", emailVerifiedAt: new Date() } });
        return { userId, cfg: { apiUrl, token: jwt.sign({ tenantId: tenant, userId, role: "OWNER" }, key) } };
      };

      /** One computer: its credential store (in memory), its session folder and its project. */
      const computer = (name: string, cfg: { apiUrl: string; token: string }) => {
        const secrets = new Map<string, string>();
        const backend = {
          get: (service: string, account: string) => secrets.get(service + "|" + account) ?? null,
          set: (service: string, account: string, secret: string) => { secrets.set(service + "|" + account, secret); },
          delete: (service: string, account: string) => secrets.delete(service + "|" + account),
        };
        const [folder, root] = ["sessions", "project"].map(part => join(base, name, part));
        mkdirSync(root, { recursive: true });
        const command = (action: string) => executorCommand({ cfg, configDir: join(base, name), args: [action], yes: true,
          print: () => undefined, env: { BRAAVO_EXECUTOR: "1" }, backend }) as Promise<number>;
        const authority = (id: string, env: NodeJS.ProcessEnv = { BRAAVO_CODING_COMPLETION: "1" }) =>
          localCompletion({ cfg, folder, root, id, env, backend }) as Promise<Authority | undefined>;
        const start = async (id: string) => {
          const completion = (await authority(id))!;
          return { completion, session: codeSession(folder, root, id, "synthetic task", "synthetic-model", false, completion) };
        };
        return { folder, command, authority, start };
      };
      const rows = () => db.codingCompletionAttestation.findMany({ where: { tenantId }, orderBy: { attestedAt: "asc" } });
      const logged = (action: string) => db.activityLog.count({ where: { tenantId, action: "coding.completion." + action } });

      const owner = await signIn(tenantId);
      const laptop = computer("laptop", owner.cfg);

      // Switches off, either side: no enrolment, no notice.
      vi.stubEnv("EXECUTOR_CONTRACT", "false");
      await expect(laptop.command("enroll")).rejects.toThrow();
      vi.stubEnv("EXECUTOR_CONTRACT", "true");
      expect(await laptop.authority("first", {})).toBeUndefined();
      // On, but this computer was never enrolled: refused before a session starts.
      await expect(laptop.authority("first")).rejects.toThrow();
      expect(await db.executorCredential.count({ where: { tenantId } })).toBe(0);

      expect(await laptop.command("enroll")).toBe(0);
      const { completion, session } = await laptop.start("first");
      expect(await rows()).toEqual([]);
      expect(await session.finish(true)).toBe("delivered");
      const [row] = await rows();
      expect(row).toMatchObject({
        tenantId, account: owner.userId, run: "first", attempt: completion.current().attempt, computerId: completion.current().device,
        outcome: "completed", workHash: closureDigest(laptop.folder, "first"), deliveredAt: expect.any(Date),
      });

      // Replays: the same authority, a restarted CLI, and the very receipt that was already spent.
      const firstKey = completionKey(completion);
      const restarted = (await laptop.authority("first"))!;
      expect(completionKey(restarted)).toBe(firstKey);
      for (const again of [completion, restarted]) {
        expect(await notifyCompletion(again, firstKey)).toBe("unknown");
        expect(await again.lookup(firstKey)).toBeNull();
        expect(await again.consumeOnce(firstKey, row.receipt)).toBeNull();
      }
      expect(await rows()).toEqual([row]);

      // Two deliveries of one receipt at the same time: one acknowledgement.
      const race = await laptop.start("race");
      const deliver = race.completion.consumeOnce.bind(race.completion);
      let acks: unknown[] = [];
      race.completion.consumeOnce = async (k, receipt) => {
        acks = await Promise.all([deliver(k, receipt), deliver(k, receipt)]);
        return acks.find(Boolean);
      };
      expect(await race.session.finish(true)).toBe("delivered");
      expect(acks.map(Boolean).sort()).toEqual([false, true]);

      // A session that did not complete sends nothing.
      const stopped = await laptop.start("stopped");
      expect(await stopped.session.finish(false)).toBeUndefined();
      expect(await rows()).toHaveLength(2);

      // Another computer of the same user, another user, another tenant: none can spend this computer's receipt.
      const waiting = await laptop.start("waiting");
      const waitingKey = completionKey(waiting.completion);
      const honest = waiting.completion.consumeOnce.bind(waiting.completion);
      let receipt = "";
      waiting.completion.consumeOnce = async (_k, issued) => { receipt = issued; throw new Error("connection lost before the send"); };
      expect(await waiting.session.finish(true)).toBe("unknown");
      expect(receipt).not.toBe("");
      for (const [name, cfg] of [["desktop", owner.cfg], ["colleague", (await signIn(tenantId)).cfg], ["stranger", (await signIn(foreign.tenantId)).cfg]] as const) {
        const other = computer(name, cfg);
        expect(await other.command("enroll")).toBe(0);
        const thief = (await other.authority("waiting"))!;
        expect(completionKey(thief)).not.toBe(waitingKey);
        expect(await thief.consumeOnce(waitingKey, receipt)).toBeNull();
        expect(await thief.consumeOnce(completionKey(thief), receipt)).toBeNull();
      }
      expect((await rows()).find(r => r.run === "waiting")).toMatchObject({ receipt, deliveredAt: null });
      expect(await honest(waitingKey, receipt)).toMatchObject({ kind: "coding.delivered.v1", receipt });

      // The platform switch goes off, then the computer is revoked, while a session is open: closed locally, not attested.
      const dark = await laptop.start("dark");
      vi.stubEnv("CODING_COMPLETION_RECEIPTS", "false");
      expect(await dark.session.finish(true)).toBe("unknown");
      vi.stubEnv("CODING_COMPLETION_RECEIPTS", "true");
      const orphan = await laptop.start("orphan");
      expect(await laptop.command("revoke")).toBe(0);
      expect(await orphan.session.finish(true)).toBe("unknown");

      expect((await rows()).map(r => [r.run, r.deliveredAt !== null])).toEqual([["first", true], ["race", true], ["waiting", true]]);
      expect([await logged("attested"), await logged("delivered")]).toEqual([3, 3]);
      expect(await db.codingCompletionAttestation.count({ where: { tenantId: foreign.tenantId } })).toBe(0);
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
