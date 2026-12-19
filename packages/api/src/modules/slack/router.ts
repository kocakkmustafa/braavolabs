import express, { type Request, type Response } from "express";
import type Redis from "ioredis";
import { createHash } from "node:crypto";
import { systemScope } from "../../middleware/system-scope";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { prisma, tenantTx } from "../../lib/db";
import { installationContext, nonce, open, provider, scopes, seal, type Settings } from "./provider";
import { receive } from "./events";

const digest = (...args: string[]) => createHash("sha256").update(JSON.stringify(args)).digest("hex");
const valid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const guard = (action: (req: Request, res: Response) => Promise<unknown>): express.RequestHandler =>
  (req, res) => { void action(req, res).catch(() => res.sendStatus(502)); };
const cookie = "__Host-slack-flow";

export function slackRouter(config: Settings, cache: Pick<Redis, "set" | "getdel" | "get" | "eval">, request = fetch) {
  const router = express.Router();
  const slack = provider(config, request);
  router.use((_req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
    next();
  });
  router.post("/events", systemScope("Slack events"), express.raw({ type: "application/json", inflate: false, limit: "128kb" }),
    guard((req, res) => receive(config, req, res, cache)));

  // The desktop never receives the Slack code. The browser never receives
  // the private completion handle. Store hashes only for lookup keys.
  router.get("/launch", systemScope("Slack launch"), guard(async (req, res) => {
    const ticket = req.query.ticket;
    const port = req.query.port;
    if (typeof port !== "string" || !/^\d{5}$/.test(port) || Number(port) < 10240 || Number(port) > 65535 ||
        !valid(ticket)) return res.sendStatus(400);
    const target = await cache.getdel("slack:launch:" + digest(ticket));
    if (!target) return res.sendStatus(410);
    const state = nonce(), browser = nonce();
    await cache.set("slack:state:" + digest(state, browser), target + ":" + port, "EX", 300);
    res.cookie(cookie, browser, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 300000 });
    const params = new URLSearchParams({
      state, client_id: config.client, redirect_uri: config.callback, scope: scopes.join(","),
    });
    return res.redirect("https://slack.com/oauth/v2/authorize?" + params);
  }));
  router.get("/callback", systemScope("Slack callback"), guard(async (req, res) => {
    const { state, code, error } = req.query;
    const browser = req.headers.cookie?.match(/(?:^|;\s*)__Host-slack-flow=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (!valid(state) || !browser) return res.sendStatus(400);
    const binding = await cache.getdel("slack:state:" + digest(state, browser));
    if (!binding) return res.sendStatus(410);
    const [target, port] = binding.split(":");
    if (!valid(target) || !port || !/^\d{5}$/.test(port)) return res.sendStatus(400);
    res.clearCookie(cookie, { secure: true, path: "/" });
    const accepted = error === undefined && typeof code === "string" && code.length > 0 && code.length <= 2048;
    // A forwarded launch link cannot install into the sender's account.
    // Only the desktop on the consenting browser's machine receives proof.
    const proof = nonce();
    const key = digest(target, proof);
    await cache.set("slack:result:" + key, accepted ? seal(config.key, key, code) : "denied", "EX", 120);
    return res.redirect(303, "http://127.0.0.1:" + port + "/slack/" + proof);
  }));

  router.use(authMiddleware);
  router.use(express.json({ limit: "2kb" }), requirePermission("integration:credentials-manage"));
  router.get("/", guard(async (req, res) => {
    const tenantId = req.auth!.tenantId;
    const installation = await prisma.slackInstallation.findUnique({
      where: { tenantId }, select: { id: true, teamId: true, teamName: true, scopes: true, revoking: true },
    });
    return res.json({ installation });
  }));
  router.post("/start", guard(async (req, res) => {
    const { tenantId, userId } = req.auth!;
    if (await prisma.slackInstallation.count({ where: { tenantId } })) return res.sendStatus(409);
    const ticket = nonce(), handle = nonce();
    const target = digest(tenantId, userId, handle);
    const active = "slack:active:" + digest(tenantId);
    if (!await cache.eval(`
      if string.sub(redis.call('GET', KEYS[1]) or '', 1, 5) == 'busy:' then return 0 end
      redis.call('SET', KEYS[1], ARGV[1], 'EX', 300)
      return 1`, 1, active, target)) return res.sendStatus(409);
    await cache.set("slack:launch:" + digest(ticket), target, "EX", 60);
    return res.json({ ticket, handle });
  }));
  router.post("/finish", guard(async (req, res) => {
    const { tenantId, userId } = req.auth!;
    const handle = req.body?.handle;
    const proof = req.body?.proof;
    if (!valid(handle) || !valid(proof)) return res.sendStatus(400);
    const target = digest(tenantId, userId, handle);
    const active = "slack:active:" + digest(tenantId);
    const key = digest(target, proof);
    const lease = "busy:" + target;
    const result = await cache.eval(`
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return nil end
      local result = redis.call('GETDEL', KEYS[2])
      if result then redis.call('SET', KEYS[1], ARGV[2], 'EX', 60) end
      return result`, 2, active, "slack:result:" + key, target, lease);
    if (typeof result !== "string") return res.sendStatus(410);
    try {
      if (result === "denied") return res.json({ status: "denied" });
      if (await prisma.slackInstallation.count({ where: { tenantId } })) return res.sendStatus(409);
      const grant = await slack.exchange(open(config.key, key, result));
      const teamId = grant.team.id;
      const sealed = seal(config.key, installationContext(config.app, tenantId, teamId), grant.access_token);
      const connected = await tenantTx(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${teamId}, 53))`;
        if (await cache.get(active) !== lease) return false;
        // An overlapping revocation may concern this bot. Retain encrypted
        // access only for explicit cleanup, never activate an ambiguous grant.
        const revoking = Boolean(await cache.get("slack:revoked:" + teamId));
        // A workspace cannot be transferred by a reinstall. Never revoke a
        // conflicting grant, which may be the incumbent bot's very same token.
        const inserted = await tx.slackInstallation.createMany({ skipDuplicates: true, data: [{
          tenantId, teamId, teamName: grant.team.name, appId: config.app,
          botUserId: grant.bot_user_id, scopes, sealed, revoking,
        }] });
        if (!inserted.count) return false;
        await tx.activityLog.create({ data: { tenantId, actor: userId, action: revoking ? "slack.quarantine" : "slack.connect", resource: "slack" } });
        return !revoking;
      });
      return connected ? res.json({ status: "connected" }) : res.sendStatus(409);
    } finally {
      await cache.eval("if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end", 1, active, lease);
    }
  }));
  router.post("/disconnect", guard(async (req, res) => {
    const { tenantId, userId } = req.auth!;
    const id = req.body?.id;
    if (typeof id !== "string" || !id) return res.sendStatus(400);
    const row = await tenantTx(async tx => {
      const where = { tenantId, id, appId: config.app };
      if (!(await tx.slackInstallation.updateMany({ where, data: { revoking: true } })).count) return null;
      return tx.slackInstallation.findFirst({ where });
    });
    if (!row) return res.sendStatus(404);
    // Quarantine before network I/O. On ambiguous failure only retry is available.
    const token = open(config.key, installationContext(config.app, tenantId, row.teamId), row.sealed);
    if (!await slack.revoke(token)) return res.sendStatus(502);
    await tenantTx(async tx => {
      const deleted = await tx.slackInstallation.deleteMany({ where: { tenantId, id } });
      if (deleted.count) await tx.activityLog.create({ data: {
        tenantId, actor: userId, action: "slack.disconnect", resource: "slack", resourceId: id,
      } });
    });
    return res.json({ disconnected: true });
  }));
  router.use((_: unknown, _req: Request, res: Response, _next: express.NextFunction) => res.sendStatus(400));
  return router;
}
