import { describe, expect, it } from "vitest";
import express from "express";
import { once } from "node:events";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import Redis from "ioredis";
import jwt from "jsonwebtoken";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("customer Slack OAuth", () => {
  it("binds browser, owner and team through consent, signed events and disconnect", async () => {
    bindEnvToTestDb();
    process.env.RLS_BIND_SYSTEM_SCOPE = "true";
    const { slackRouter } = await import("../../modules/slack/router");
    const { scopes } = await import("../../modules/slack/provider");
    const db = makeClient();
    const cache = new Redis(process.env.TEST_REDIS_URL!);
    const settings = { client: "test", secret: "test", signing: "test", app: "ATEST",
      key: randomBytes(32), callback: "https://example.invalid/callback" };
    const suffix = randomBytes(8).toString("hex").toUpperCase();
    const teams = ["TA" + suffix, "TB" + suffix];
    const methods: string[] = [];
    let revoke = false;
    const api = express();
    api.use(slackRouter(settings, cache, async (url, init) => {
      methods.push(String(url));
      if (String(url).endsWith("/auth.revoke")) return Response.json({ ok: revoke, revoked: revoke });
      const code = (init!.body as URLSearchParams).get("code");
      return Response.json({ ok: true, app_id: settings.app, token_type: "bot",
        access_token: "synthetic-" + code, bot_user_id: "UBOT", is_enterprise_install: false,
        team: { id: code, name: "Team " + code }, scope: scopes.join(",") });
    }));
    const server = api.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const tenants: string[] = [];
    async function owner(tenantId = "") {
      if (!tenantId) {
        tenantId = (await seedTenant(db, "slack")).tenantId;
        tenants.push(tenantId);
      }
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid", role: "OWNER" } });
      const token = jwt.sign({ userId, tenantId }, process.env.JWT_SECRET!);
      return (path: string, body?: object) => fetch(base + path, {
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        method: body ? "POST" : "GET", body: JSON.stringify(body),
      });
    }
    type Client = Awaited<ReturnType<typeof owner>>;
    async function consent(client: Client, code?: string) {
      const { ticket, handle } = await (await client("/start", {})).json();
      const launch = await fetch(base + "/launch?port=55555&ticket=" + ticket, { redirect: "manual" });
      const location = new URL(launch.headers.get("location")!);
      expect(location.origin).toBe("https://slack.com");
      const cookie = launch.headers.get("set-cookie")!.split(";")[0]!;
      const callback = base + "/callback?state=" + location.searchParams.get("state") +
        (code ? "&code=" + code : "&error=access_denied");
      expect((await fetch(callback)).status).toBe(400);
      const responses = await Promise.all([1, 2].map(() => fetch(callback, { redirect: "manual", headers: { cookie } })));
      expect(responses.map(r => r.status).sort()).toEqual([303, 410]);
      const redirected = new URL(responses.find(r => r.status === 303)!.headers.get("location")!);
      expect(redirected.origin).toBe("http://127.0.0.1:55555");
      expect((await client("/finish", { handle, proof: "0".repeat(64) })).status).toBe(410);
      return { handle, proof: redirected.pathname.split("/").pop() };
    }
    try {
      const a = await owner(), b = await owner(), other = await owner(tenants[0]);
      expect(await (await a("/finish", await consent(a))).json()).toEqual({ status: "denied" });
      expect(methods).toHaveLength(0);
      const handle = await consent(a, teams[0]);
      expect((await b("/finish", handle)).status).toBe(410);
      expect((await other("/finish", handle)).status).toBe(410);
      expect((await a("/finish", handle)).status).toBe(200);
      expect((await a("/finish", handle)).status).toBe(410);
      expect((await b("/finish", await consent(b, teams[0]))).status).toBe(409);
      expect((await b("/finish", await consent(b, teams[1]))).status).toBe(200);
      const { installation } = await (await a("/")).json();
      expect(installation).toEqual({ id: expect.any(String), teamId: teams[0],
        teamName: "Team " + teams[0], scopes, revoking: false });
      expect((await b("/disconnect", { id: installation.id })).status).toBe(404);
      await db.slackInstallation.updateMany({ where: { tenantId: { in: tenants } }, data: { createdAt: new Date(Date.now() - 10000) } });
      async function event(type: string, team = teams[0], authTeam = team, secret = "test") {
        const ts = String(Math.floor(Date.now() / 1000));
        const body = JSON.stringify({ api_app_id: settings.app, team_id: team, type: "event_callback",
          event_id: "Ev" + suffix + type.replaceAll("_", ""), event_time: Number(ts),
          authorizations: [{ team_id: authTeam, user_id: "UBOT", is_bot: true }],
          event: { type, user: "UPERSON", text: "private", channel_type: "im" } });
        const mac = createHmac("sha256", secret).update("v0:" + ts + ":" + body).digest("hex");
        return (await fetch(base + "/events", { method: "POST", body, headers: {
          "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": "v0=" + mac,
        } })).status;
      }
      expect(await event("message", teams[0], teams[0], "wrong")).toBe(401);
      expect(await event("message", teams[0], teams[1])).toBe(204);
      expect(await event("app_mention")).toBe(204);
      expect(await event("app_mention")).toBe(204);
      expect(await event("message", teams[1])).toBe(204);
      expect((await a("/disconnect", { id: installation.id })).status).toBe(502);
      expect(await event("message")).toBe(204);
      const audit = await db.activityLog.findMany({ where: { tenantId: { in: tenants }, action: { in: ["slack.mention", "slack.dm"] } } });
      expect(audit).toHaveLength(2);
      expect(audit).toContainEqual(expect.objectContaining({ tenantId: tenants[0], action: "slack.mention" }));
      expect(audit).toContainEqual(expect.objectContaining({ tenantId: tenants[1], action: "slack.dm" }));
      expect(JSON.stringify(audit)).not.toContain("private");
      revoke = true;
      expect((await a("/disconnect", { id: installation.id })).status).toBe(200);
      await db.slackInstallation.updateMany({ where: { tenantId: tenants[1] }, data: { createdAt: new Date() } });
      expect(await event("app_uninstalled", teams[1])).toBe(204);
      expect(await (await b("/")).json()).toEqual({ installation: null });
      expect((await b("/finish", await consent(b, teams[1]))).status).toBe(409);
      const quarantined = (await (await b("/")).json()).installation;
      expect(quarantined.revoking).toBe(true);
      expect((await b("/disconnect", { id: quarantined.id })).status).toBe(200);
      expect(methods.every(m => /^https:\/\/slack.com\/api\/(oauth.v2.access|auth.revoke)$/.test(m))).toBe(true);
    } finally {
      server.close();
      cache.disconnect();
      await dropTenants(db, tenants);
      await db.$disconnect();
    }
  }, 30000);
});
