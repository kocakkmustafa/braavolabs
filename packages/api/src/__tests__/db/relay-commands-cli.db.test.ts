/**
 * SOH-04: the whole path of one command with every switch on. A phone posts over HTTP to the real relay routes (real
 * Redis, real account check in the database), the real braavo (its source, from the checkout named by BRAAVO_CLI_DIR)
 * takes it from its command stream and drives a program that speaks the codex app-server protocol, and the phone reads
 * the receipt. The program is a stand-in written here: no model, no vendor account and no live server is used.
 *
 * CI checks the CLI out at a pinned commit (.github/workflows/ci.yml). A laptop without BRAAVO_CLI_DIR skips; where the
 * database tests are required, a missing CLI fails instead.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** Answers like `codex app-server` (codex-cli 0.169.0 schema) and notes every request it gets. */
const STAND_IN = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const answers = {
  "initialize": () => ({ userAgent: "stand-in" }),
  "thread/start": () => ({ thread: { id: "thread-1" }, approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: { type: "readOnly" } }),
  "turn/start": () => ({ turn: { id: "turn-1", status: "inProgress", items: [] } }),
  "turn/steer": (p) => ({ turnId: p.expectedTurnId }),
  "turn/interrupt": () => ({}),
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const text = m.params && m.params.input ? m.params.input[0].text : undefined;
  appendFileSync(join(__dirname, "requests"), JSON.stringify({ method: m.method, text, turn: m.params && m.params.expectedTurnId }) + "\\n");
  if (answers[m.method]) send({ id: m.id, result: answers[m.method](m.params) });
  if (m.method === "turn/start") send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress", items: [] } } });
});
`;

type Signal = { type: string; seq: number; turnId?: string | null; commandId?: string; outcome?: string };

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL || !cli || process.platform === "win32")("SOH-04: a phone command reaches the program's turn", () => {
  it("once and in order, also across a lost Redis connection; an old turn and another workspace are refused; Stop ends it", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
    const load = (name: string) => import(/* @vite-ignore */ join(cli!, "src/forge", name));
    const { RelayBridge } = await load("relay-bridge.ts");
    const { createRelayTransport } = await load("relay-transport.ts");
    const { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged } = await load("spawn.ts");
    const { RunTurns } = await load("spawn-turns.ts");
    const { relayRouter } = await import("../../modules/relay/router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");

    const subscribers = vi.spyOn(redis, "duplicate");
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/v1/relay", relayRouter); // the mount of src/index.ts
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const db = makeClient();
    const tenants: string[] = [];
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "soh04-")));
    const turns = new RunTurns({ program: "codex", dir: null });
    const childRef = makeChildRef();
    let ended: Promise<number> | undefined;
    try {
      await once(server, "listening");
      const apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
      const signIn = async (name: string) => {
        const { tenantId } = await seedTenant(db, name);
        tenants.push(tenantId);
        const userId = randomUUID();
        await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid", emailVerifiedAt: new Date() } });
        return { tenantId, token: jwt.sign({ tenantId, userId, role: "OWNER" }, key) };
      };
      const owner = await signIn("soh04"), stranger = await signIn("soh04-other");

      // The computer: what `braavo spawn --bridge codex app-server` builds with BRAAVO_RELAY_RECEIPTS=1.
      const program = join(folder, "codex.cjs");
      writeFileSync(program, STAND_IN, { mode: 0o700 });
      const transport = createRelayTransport({
        cfg: { apiUrl, token: owner.token }, receipts: true, save: () => undefined,
        // Receipts travel in requests of their own and may overtake each other; here one always does.
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (typeof init?.body === "string" && init.body.includes('"command-receipt"') && init.body.includes("cmd_00000005")) await new Promise(r => setTimeout(r, 500));
          return fetch(url, init);
        },
      });
      const bridge = new RelayBridge(transport, makeSpawnBridgeHandlers(childRef, undefined, undefined, { killGraceMs: 2_000 }, undefined, turns), { receipts: true });
      ended = spawnVendorBridged(program, ["app-server"], { cwd: folder, bridge, childRef, label: "codex", turns, receipts: true }) as Promise<number>;
      const requests = () => existsSync(join(folder, "requests"))
        ? readFileSync(join(folder, "requests"), "utf8").trim().split("\n").map(l => JSON.parse(l) as { method: string; text?: string; turn?: string }) : [];
      const carriedOut = () => requests().filter(r => r.text !== undefined);

      // The phone.
      const call = async (path: string, token = owner.token, body?: unknown) => {
        const res = await fetch(apiUrl + "/relay/sessions" + path, {
          method: body ? "POST" : "GET",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, body: await res.json().catch(() => null) as any };
      };
      const until = <T>(read: () => Promise<T> | T) => vi.waitFor(read, { timeout: 15_000, interval: 50 });
      const id = await until(async () => {
        const { sessions } = (await call("")).body;
        expect(sessions).toHaveLength(1);
        return sessions[0].sessionId as string;
      });
      const signals = async () => ((await call(`/${id}/events/poll?after=0&include=turn,command-receipt`)).body.events as Signal[])
        .filter(e => e.type === "turn" || e.type === "command-receipt");
      const turn = async () => (await signals()).filter(e => e.type === "turn").at(-1)?.turnId;
      const outcomes = async () => (await signals()).filter(e => e.type === "command-receipt").map(e => [e.commandId, e.outcome]);
      const send = (commandId: string, command: Record<string, unknown>, token?: string) => call(`/${id}/commands`, token, { ...command, commandId });
      await until(async () => { expect(await turn()).toBeTruthy(); expect(requests().at(-1)?.method).toBe("thread/start"); });

      // Idle: the message starts a turn. The turn the phone then sees takes the next one.
      const launch = (await turn())!;
      expect((await send("cmd_00000001", { type: "steer", message: "first", turnId: launch })).status).toBe(202);
      await until(async () => { expect(await outcomes()).toEqual([["cmd_00000001", "written"]]); expect(await turn()).not.toBe(launch); });
      expect((await send("cmd_00000002", { type: "steer", message: "second", turnId: await turn() })).status).toBe(202);
      await until(async () => expect(await outcomes()).toHaveLength(2));

      // Another workspace learns nothing; a command for the old turn is refused and never reaches the program.
      expect((await send("cmd_00000003", { type: "steer", message: "foreign" }, stranger.token)).status).toBe(404);
      expect((await send("cmd_00000004", { type: "steer", message: "for the old turn", turnId: launch })).status).toBe(202);
      await until(async () => expect((await outcomes()).at(-1)).toEqual(["cmd_00000004", "refused_stale_turn"]));

      // The computer's stream loses its Redis connection. What is sent before it is back is not lost, not doubled, not reordered.
      expect(subscribers).toHaveBeenCalledTimes(1);
      const sub = subscribers.mock.results[0]!.value as typeof redis;
      const closed = once(sub, "close");
      sub.stream.destroy();
      await closed;
      for (const n of [5, 6]) expect((await send(`cmd_0000000${n}`, { type: "steer", message: `sent in the gap ${n}` })).status).toBe(202);
      // The order that counts is the one in which the program got them (below); each has exactly one receipt.
      await until(async () => expect((await outcomes()).slice(3).sort()).toEqual([["cmd_00000005", "written"], ["cmd_00000006", "written"]]));
      expect(carriedOut()).toEqual([
        { method: "turn/start", text: "first" },
        ...["second", "sent in the gap 5", "sent in the gap 6"].map(text => ({ method: "turn/steer", text, turn: "turn-1" })),
      ]);

      expect((await send("cmd_00000007", { type: "kill" })).status).toBe(202);
      await ended;
      await until(async () => expect((await outcomes()).at(-1)).toEqual(["cmd_00000007", "signalled"]));
      expect((await send("cmd_00000008", { type: "steer", message: "after the end" })).status).toBe(404);
      expect(carriedOut()).toHaveLength(4);
    } finally {
      childRef.current?.kill?.("SIGKILL");
      await ended?.catch(() => undefined);
      server.closeAllConnections();
      server.close();
      await dropTenants(db, tenants);
      await db.$disconnect();
      await prisma.$disconnect();
      subscribers.mockRestore();
      redis.disconnect();
      rmSync(folder, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  }, 90_000);
});
