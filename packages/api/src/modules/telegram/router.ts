import { Router, type Request, type Response } from "express";
import { tenantTx } from "../../lib/db";
import { pairingAuthority, type AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { systemScope } from "../../middleware/system-scope";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { confirmTelegramJob, pendingTelegramJobs } from "./confirm";
import { botIdSchema, telegramJobStore } from "./job-store";
import { createTelegramJob, type TelegramJobAuthority } from "./jobs";
import { startWithLivePhone } from "./phone-session";
import { telegramWebhook, type ChatRoute } from "./webhook";

// AJS-10 c, mounted at /api/v1/telegram/v1. 404 for everything while
// TELEGRAM_CHANNEL is off. See telegram.md.
export type TelegramChannel = {
  botId: string;
  secret: string;
  /** jobs/start as the confirming phone's own request. Absent: a consent is stored and no job is started. */
  start?: (req: Request) => TelegramJobAuthority["start"];
  route?: ChatRoute;
};

/** Read once at startup. On but incomplete must not start, as for Slack. */
export function telegramChannelFromEnv(env: NodeJS.ProcessEnv = process.env): TelegramChannel | null {
  if (env.TELEGRAM_CHANNEL !== "true") return null;
  const botId = botIdSchema.safeParse(env.TELEGRAM_BOT_ID);
  const secret = env.TELEGRAM_WEBHOOK_SECRET ?? "";
  // Telegram allows 1-256 of these characters; a short one could be guessed.
  if (!botId.success || !/^[A-Za-z0-9_-]{32,256}$/.test(secret) || env.RLS_BIND_SYSTEM_SCOPE !== "true") {
    throw new Error("Incomplete Telegram channel configuration");
  }
  return { botId: botId.data, secret };
}

const notFound = (res: Response) => { res.status(404).json({ error: "Not found" }); };

export function telegramRouter(channel: TelegramChannel | null = telegramChannelFromEnv()) {
  const r = Router();
  if (!channel) {
    r.use((_req, res) => notFound(res));
    return r;
  }
  const { botId, secret, start, route } = channel;
  r.post("/webhook", systemScope("webhook:telegram"), telegramWebhook({ botId, secret, route }));

  r.use(authMiddleware, (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); },
    rateLimit({ keyPrefix: "rl:telegram", windowMs: 60_000, maxRequests: 60,
      identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  // The owner's access token plus the phone's pairing handle, bound to the live
  // phone session. One generic 404 for every refusal.
  type Op = (req: Request, pairing: AuthorityTransaction, actor: Scope) => Promise<{ status: number; body: unknown } | null>;
  const phone = (path: string, op: Op) => r.post(path, (req, res) => {
    (async () => {
      const pairing = pairingAuthority();
      const handle = takePairingHandle(req);
      if (!pairing || !handle || !req.auth || currentTenantId() !== req.auth.tenantId || !req.is("application/json")) return null;
      const verified = new WeakMap<Request, Scope>();
      if (!await bindPairingRequest(verified, req, "phone", handle)) return null;
      const actor = verified.get(req);
      if (!actor || actor.userId !== req.auth.userId || actor.tenantId !== req.auth.tenantId) return null;
      return op(req, pairing, actor);
    })().then(out => { if (out) res.status(out.status).json(out.body); else notFound(res); }, () => notFound(res));
  });

  phone("/pending", async (_req, _pairing, actor) => ({ status: 200, body: { jobs: await pendingTelegramJobs(botId, actor) } }));
  phone("/confirm", async (req, pairing, actor) => {
    const updateId = await confirmTelegramJob(botId, pairing, actor, req.body);
    if (!updateId) return null;
    if (!start) return { status: 202, body: { status: "CONFIRMED" } };
    // The consent is already stored, so from here the answer is about the job
    // only. START_UNCONFIRMED covers a refused and an ambiguous start.
    const created = await createTelegramJob(telegramJobStore({
      botId, transaction: tenantTx, start: startWithLivePhone(pairing, start(req)),
    }), updateId);
    return created ? { status: 201, body: { status: "STARTED" } } : { status: 409, body: { status: "START_UNCONFIRMED" } };
  });
  return r;
}
