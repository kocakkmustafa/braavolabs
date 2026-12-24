/**
 * ONY-15: the whole path of a sealed session with every switch on. The real braavo relay code (its source, from the
 * checkout named by BRAAVO_CLI_DIR) seals and posts over HTTP to the real relay routes (real Redis, both identities read
 * from the real database), and the phone engine opens, answers and approves. Then: what Redis holds, a stranger, one
 * phone removed and one signed out while the session runs, and a computer whose key was revoked. The phone engine is the CLI's test copy of the phone app's file.
 *
 * CI checks the CLI out at a pinned commit (.github/workflows/ci.yml). A laptop without BRAAVO_CLI_DIR skips; where the
 * database tests are required, a missing CLI fails instead.
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dbTestsRequired, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const cli = process.env.BRAAVO_CLI_DIR;
if (dbTestsRequired && !cli) {
  throw new Error("BRAAVO_CLI_DIR is unset while CI=true/REQUIRE_DB_TESTS=1: the CLI-to-platform test must run in CI, not skip.");
}

bindEnvToTestDb();

function identity() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    publicKey: "04" + Buffer.from(x!, "base64url").toString("hex") + Buffer.from(y!, "base64url").toString("hex"),
    sign: async (s: string) => sign("sha256", Buffer.from(s), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL || !cli || process.platform === "win32")("ONY-15: a sealed session from the computer to the phone and back", () => {
  it("text, approval and message pass; the server holds none of it; removal and sign-out end reading and writing", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const flag of ["RELAY_SEALED_ENVELOPE", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"]) vi.stubEnv(flag, "true");
    const load = (name: string) => import(/* @vite-ignore */ join(cli!, "src/forge", name));
    const { RelayBridge } = await load("relay-bridge.ts");
    const { createRelayTransport } = await load("relay-transport.ts");
    const { sealTransport } = await load("relay-sealed-transport.ts");
    const { nodeSealedCrypto } = await load("relay-sealed-node.ts");
    const { SealedPhone } = await load("__tests__/relay-sealed-phone.ts");
    const { relayRouter } = await import("../../modules/relay/router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const { currentTenantId } = await import("../../lib/tenant-context");
    const { configureCredentialExecutor } = await import("../../lib/device-credential-store");

    const db = makeClient();
    // Phone keys are read as aicos_pairing: its own login in CI, a role switch per transaction on a laptop.
    const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;
    const pairingDb = pairingUrl ? new PrismaClient({ datasources: { db: { url: pairingUrl } } }) : db;
    configureCredentialExecutor(action => pairingDb.$transaction(async tx => {
      if (!pairingUrl) await tx.$executeRawUnsafe("SET LOCAL ROLE aicos_pairing");
      const [bound] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT current_user = 'aicos_pairing' AND set_config('app.tenant_id', ${currentTenantId()}, true) IS NOT NULL AS ok`;
      if (!bound?.ok) throw new Error("pairing executor unavailable");
      return action(tx);
    }));

    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/v1/relay", relayRouter); // the mount of src/index.ts
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const tenants: string[] = [];
    const stops: (() => unknown)[] = [];
    try {
      await once(server, "listening");
      const apiUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/v1";
      const signIn = async (name: string) => {
        const { tenantId } = await seedTenant(db, name);
        tenants.push(tenantId);
        const userId = randomUUID();
        await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid", emailVerifiedAt: new Date() } });
        return { tenantId, userId, token: jwt.sign({ tenantId, userId, role: "OWNER" }, key) };
      };
      const owner = await signIn("ony15"), stranger = await signIn("ony15-other");
      const account = { tenantId: owner.tenantId, userId: owner.userId };

      const computer = { computerId: randomUUID(), keyId: "hk1", ...identity() };
      const hostKid = `executor.${computer.computerId}.${computer.keyId}`;
      await db.executorCredential.create({ data: { ...account, computerId: computer.computerId, keyId: computer.keyId, publicKey: computer.publicKey } });
      // A phone in its own login, with the lasting key its paired key vouched for. The pairing sessions (five minutes) are over.
      const enroll = async () => {
        const me = identity(), paired = identity(), begun = new Date(Date.now() - 300_000);
        const [sessionId, phoneSession, installationId, keyId, pushSessionId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const times = { authenticatedAt: begun, expiresAt: new Date(Date.now() - 1_000) };
        await db.pairingSession.createMany({ data: [
          { id: sessionId, ...account, side: "owner", ...times }, { id: phoneSession, ...account, side: "phone", ...times },
        ] });
        await db.deviceCredential.create({ data: { ...account, sessionId, phoneSession, deviceId: randomUUID(), keyId: randomUUID(), publicKey: paired.publicKey,
          challengeHash: createHash("sha256").update(randomUUID()).digest("hex"),
          authorizedAt: begun, validUntil: new Date(begun.getTime() + 60_000), enrolledAt: begun } });
        await db.pushSession.create({ data: { id: pushSessionId, ...account, expiresAt: new Date(Date.now() + 3_600_000) } });
        await db.phoneInstallation.create({ data: { ...account, installationId, keyId, publicKey: me.publicKey, deviceKey: paired.publicKey, pushSession: pushSessionId } });
        return { kid: `phone.${installationId}.${keyId}`, installationId, pushSessionId, token: jwt.sign({ ...account, role: "OWNER", pushSessionId }, key), ...me };
      };
      const phoneKey = await enroll(), notAllowed = await enroll();

      // The computer: what `braavo spawn --bridge` and `daemon run --relay` build with BRAAVO_SEALED_RELAY=1.
      const got: string[] = [], asked: string[] = [];
      const cfg = { apiUrl, token: owner.token };
      const allow = new Map([[phoneKey.kid, phoneKey.publicKey]]);
      const transport = sealTransport(createRelayTransport({ cfg, sealed: true, save: () => undefined }), {
        cfg, identity: computer, allowed: (kid: string) => allow.get(kid), onUnknownPhone: (p: { kid: string }) => { asked.push(p.kid); },
      });
      const bridge = new RelayBridge(transport, {
        onSteer: (m: string) => { got.push("steer " + m); }, onApprove: async (id: string) => { got.push("approve " + id); },
        onReject: async (id: string) => { got.push("reject " + id); }, onKill: async () => { got.push("kill"); }, currentTurnId: () => null,
      });
      stops.push(() => bridge.stop());

      const call = async (path: string, body?: unknown, token = owner.token) => {
        const res = await fetch(apiUrl + "/relay/sessions" + path, {
          method: body ? "POST" : "GET",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, body: await res.json().catch(() => null) as any };
      };
      const until = <T>(read: () => Promise<T> | T) => vi.waitFor(read, { timeout: 15_000, interval: 50 });

      await bridge.start({ surface: "cli", label: "Private label", cwd: "/private/folder" });
      const { sessions } = (await call("")).body;
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sealed).toBe(true);
      const id = sessions[0].sessionId as string;
      const poll = async (token: string) =>
        (await call(`/${id}/events/poll?after=0&include=sealed`, undefined, token)).body as { events: any[]; sealed?: string };
      const events = async (token = phoneKey.token) => (await poll(token)).events;
      await until(async () => expect((await events()).some(e => e.type === "sealed-key")).toBe(true));
      await until(() => expect(asked).toEqual([notAllowed.kid])); // the owner's phone, but not allowed on the computer yet

      const phone = (me: typeof phoneKey) => {
        const shown: any[] = [];
        let after = 0, clear: any;
        const engine = new SealedPhone({
          sessionId: id, crypto: nodeSealedCrypto, me, host: { kid: hostKid, publicKey: computer.publicKey },
          onEvents: (e: any[]) => { shown.push(...e.map(x => x.event)); },
          post: async (frame: unknown) => { const r = await call(`/${id}/commands`, frame, me.token); if (r.status !== 202) throw new Error("refused " + r.status); },
        });
        stops.push(() => engine.close());
        const read = async () => {
          for (const e of (await events(me.token)).filter(x => x.seq > after)) {
            after = e.seq;
            if (e.type === "approval-request") clear = e;
            await engine.receive(e).catch(() => undefined);
          }
        };
        return { engine, shown, read, clear: () => clear };
      };
      const mine = phone(phoneKey), other = phone(notAllowed);
      await until(async () => { await mine.read(); expect(mine.engine.getState()).toBe("open"); });
      await other.read();

      await bridge.emitAgentTurn("Private plan alpha");
      await bridge.emitApprovalRequest("act-1", "shell.exec", "Private: run the billing export?");
      await until(async () => { await mine.read(); expect(mine.shown).toHaveLength(2); });
      expect(mine.shown[0]).toMatchObject({ type: "agent-turn", summary: "Private plan alpha" });
      expect(mine.engine.dialog(mine.clear())).toBe("Private: run the billing export?");
      await other.read();
      expect(other.shown).toEqual([]);

      // A yes counts only when the phone's sealed yes and the server's record have both arrived.
      await mine.engine.steer({ message: "Private answer beta" });
      await until(() => expect(got).toEqual(["steer Private answer beta"]));
      await mine.engine.approve("act-1");
      await new Promise(r => setTimeout(r, 300));
      expect(got).toHaveLength(1);
      expect((await call(`/${id}/commands`, { type: "approve", actionId: "act-1" })).status).toBe(202);
      await until(() => expect(got).toEqual(["steer Private answer beta", "approve act-1"]));

      // Everything Redis holds for this session, and what an old phone app reads, is free of the content.
      const held: string[] = [];
      for (const k of await redis.keys("*")) {
        const type = await redis.type(k);
        held.push(k + JSON.stringify(type === "string" ? await redis.get(k) : type === "list" ? await redis.lrange(k, 0, -1)
          : type === "hash" ? await redis.hgetall(k) : type === "set" ? await redis.smembers(k)
            : type === "zset" ? await redis.zrange(k, 0, -1) : await redis.xrange(k, "-", "+")));
      }
      const all = held.filter(text => text.includes(id)).join("\n");
      expect(all).toContain("sealed-key");
      expect(all).not.toMatch(/Private|\/private\/folder/);
      expect(JSON.stringify((await call(`/${id}/events/poll?after=0`)).body)).not.toMatch(/Private|sealed-key/);
      expect((await call(`/${id}/commands`, { type: "steer", message: "readable" })).status).toBe(409);
      expect((await call(`/${id}/events/poll?after=0&include=sealed`, undefined, stranger.token)).status).toBe(404);
      expect((await call(`/${id}/sealed-peers`, undefined, stranger.token)).status).toBe(404);

      // The owner in a login without a phone key (a browser, the computer itself) reads no sealed frame and is told so.
      expect(await poll(owner.token)).toMatchObject({ sealed: "refused" });
      expect((await events(owner.token)).some(e => e.type.startsWith("sealed"))).toBe(false);
      expect((await call(`/${id}/sealed-peers`)).body.you).toBeNull();
      expect((await call(`/${id}/sealed-peers`, undefined, phoneKey.token)).body.you).toBe(phoneKey.kid);

      // The phone is removed. From that moment it cannot write or read, and what the computer says next is under a key it
      // never had: not even every frame of the session, taken from another phone, opens it.
      const lastEpoch = async () => Math.max(...(await events(notAllowed.token)).filter(e => e.type === "sealed").map(e => e.epoch as number));
      const before = await lastEpoch();
      allow.set(notAllowed.kid, notAllowed.publicKey);
      await db.phoneInstallation.updateMany({ where: { ...account, installationId: phoneKey.installationId }, data: { revokedAt: new Date() } });
      await expect(mine.engine.steer({ message: "after the removal" })).rejects.toThrow("refused");
      expect(await poll(phoneKey.token)).toMatchObject({ sealed: "refused" });
      expect((await call(`/${id}/sealed-peers`)).body.phones.map((p: any) => p.kid)).toEqual([notAllowed.kid]);
      await bridge.emitAgentTurn("Private plan gamma");
      await until(async () => { await other.read(); expect(other.shown.map(e => e.summary)).toContain("Private plan gamma"); });
      expect(await lastEpoch()).toBeGreaterThan(before);
      for (const e of await events(notAllowed.token)) await mine.engine.receive(e).catch(() => undefined);
      expect(mine.shown.map(e => e.summary)).not.toContain("Private plan gamma");

      // The other phone signs out: over at once as well, although its access token still runs.
      await db.pushSession.delete({ where: { id: notAllowed.pushSessionId } });
      await expect(other.engine.steer({ message: "after the sign-out" })).rejects.toThrow("refused");
      expect(await poll(notAllowed.token)).toMatchObject({ sealed: "refused" });
      expect((await call(`/${id}/sealed-peers`)).body.phones).toEqual([]);

      // Stop is never sealed and never blocked. A computer whose key is revoked can say nothing more.
      expect((await call(`/${id}/commands`, { type: "kill" })).status).toBe(202);
      await until(() => expect(got.at(-1)).toBe("kill"));
      expect(got).toHaveLength(3);
      await db.executorCredential.updateMany({ where: { ...account, computerId: computer.computerId }, data: { revokedAt: new Date() } });
      expect((await call(`/${id}/sealed-peers`)).status).toBe(409);
    } finally {
      for (const stop of stops.reverse()) await stop();
      server.closeAllConnections();
      server.close();
      await dropTenants(db, tenants);
      if (pairingDb !== db) await pairingDb.$disconnect();
      await db.$disconnect();
      await prisma.$disconnect();
      redis.disconnect();
      vi.unstubAllEnvs();
    }
  }, 90_000);
});
