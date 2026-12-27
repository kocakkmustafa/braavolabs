import { Router, type Request, type Response } from "express";
import { isBudgetRefusal } from "../spend-cap/run-budget";
import { z, ZodError } from "zod";
import { tenantTx } from "../../lib/db";
import { pairingAuthority, type AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { authMiddleware, type AuthPayload } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { systemScope } from "../../middleware/system-scope";
import { showsHeader } from "../approval/paired-approval";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { startJob } from "../jobs/router";
import { confirmSchema, confirmTelegramJob, pendingTelegram } from "./confirm";
import { choiceSchema, telegramGate } from "./gate";
import { telegramGateStore } from "./gate-store";
import { botIdSchema, telegramJobStore } from "./job-store";
import { createTelegramJob, startPlace, StartRefused, type TelegramJobAuthority } from "./jobs";
import { issueLinkCode, readLink, unlink } from "./links";
import { linkStands, startWithLivePhone } from "./phone-session";
import { consentWithStart, declineTelegramJob, endUntried, keepsQuestionHeader, openTelegramJob, untried, waitingYes } from "./waiting";
import { telegramWebhook, type ChatRoute } from "./webhook";

// AJS-10 c, mounted at /api/v1/telegram/v1. 404 for everything while
// TELEGRAM_CHANNEL is off. See telegram.md.
export type TelegramChannel = {
  botId: string;
  secret: string;
  /** Public name of the bot, for a link that opens its chat. Without it the person finds the bot themselves. */
  botName?: string;
  /** jobs/start as the confirming account's own request; replaced only in tests. */
  start?: (auth: AuthPayload) => TelegramJobAuthority["start"];
  route?: ChatRoute;
};

/** Read once at startup. On but incomplete must not start, as for Slack. */
export function telegramChannelFromEnv(env: NodeJS.ProcessEnv = process.env): TelegramChannel | null {
  if (env.TELEGRAM_CHANNEL !== "true") return null;
  const botId = botIdSchema.safeParse(env.TELEGRAM_BOT_ID);
  const secret = env.TELEGRAM_WEBHOOK_SECRET ?? "";
  const botName = env.TELEGRAM_BOT_USERNAME ?? "";
  // Telegram allows 1-256 of these characters; a short one could be guessed.
  if (!botId.success || !/^[A-Za-z0-9_-]{32,256}$/.test(secret) || !/^([A-Za-z0-9_]{5,32})?$/.test(botName) ||
      env.RLS_BIND_SYSTEM_SCOPE !== "true") {
    throw new Error("Incomplete Telegram channel configuration");
  }
  return { botId: botId.data, secret, ...(botName ? { botName } : {}) };
}

/** The same code path as POST /jobs/start. A refusal is its status; anything else may have created a run and stays a throw. */
const startThroughJobs = (auth: AuthPayload): TelegramJobAuthority["start"] => async (_phone, body) => {
  try {
    return (await startJob(auth, body)).status;
  } catch (error) {
    if (error instanceof AppError) return error.statusCode;
    if (error instanceof ZodError) return 400;
    throw error;
  }
};

/** Something failed: no refusal, and nothing is said about what was done. */
const tryAgain = (res: Response) => { res.status(503).json({ error: "Try again" }); };
const notFound = (res: Response) => { res.status(404).json({ error: "Not found" }); };
const decideSchema = z.looseObject({ updateId: z.string() });

export function telegramRouter(channel: TelegramChannel | null = telegramChannelFromEnv()) {
  const r = Router();
  if (!channel) {
    r.use((_req, res) => notFound(res));
    return r;
  }
  const { botId, secret, botName, start = startThroughJobs, route } = channel;
  r.post("/webhook", systemScope("webhook:telegram"), telegramWebhook({ botId, secret, route }, pairingAuthority));

  r.use(authMiddleware, (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); },
    rateLimit({ keyPrefix: "rl:telegram", windowMs: 60_000, maxRequests: 60,
      identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  // Seeing and ending one's own link needs the ordinary login only: neither gives a chat anything.
  r.get("/link", (req, res) => {
    const pairing = pairingAuthority();
    if (!pairing || !req.auth) { notFound(res); return; }
    readLink(botId, pairing, req.auth).then(link => { res.json({ link, bot: botName ?? null }); }, () => tryAgain(res));
  });
  r.delete("/link", (req, res) => {
    if (!req.auth) { notFound(res); return; }
    const { tenantId, userId } = req.auth;
    unlink(botId, tenantId, { userId }).then(ended => { res.json({ ended }); }, () => tryAgain(res));
  });

  // The owner's access token plus the phone's pairing handle, bound to the live
  // phone session. One generic 404 for every refusal, 503 for a failure.
  type Op = (req: Request, pairing: AuthorityTransaction, actor: Scope) => Promise<{ status: number; body: unknown } | null>;
  const phone = (path: string, op: Op) => r.post(path, (req, res, next) => {
    (async () => {
      const pairing = pairingAuthority();
      const handle = takePairingHandle(req);
      if (!pairing || !handle || !req.auth || currentTenantId() !== req.auth.tenantId || !req.is("application/json")) return null;
      const verified = new WeakMap<Request, Scope>();
      if (!await bindPairingRequest(verified, req, "phone", handle)) return null;
      const actor = verified.get(req);
      if (!actor || actor.userId !== req.auth.userId || actor.tenantId !== req.auth.tenantId) return null;
      return op(req, pairing, actor);
    })().then(out => { if (out) res.status(out.status).json(out.body); else notFound(res); },
      error => { if (error instanceof ZodError) notFound(res); else if (isBudgetRefusal(error)) next(error); else tryAgain(res); });
  });

  phone("/link", async (req, pairing, actor) => {
    const issued = await issueLinkCode(botId, pairing, actor, req.auth?.tokenVersion);
    if (!issued) return null;
    // The person's own fact, told only to their live phone session.
    if (issued === "company") return { status: 409, body: { error: "one_company_required" } };
    const { code, seconds } = issued;
    return { status: 201, body: { code, expiresInSeconds: seconds,
      url: botName ? `https://t.me/${botName}?start=${code}` : null } };
  });
  phone("/pending", async (req, pairing, actor) => ({ status: 200, body: await pendingTelegram(botId, pairing, actor, req.body) }));
  // OTO-02 (APPROVALS_WAIT, OFF = 404): a waiting question is opened before a yes, and a no ends it.
  phone("/open", async (req, pairing, actor) => {
    const job = await openTelegramJob(botId, pairing, actor, req.body);
    return job && { status: 200, body: job };
  });
  phone("/decline", async (req, _pairing, actor) => {
    const answer = await declineTelegramJob(botId, actor, req.body);
    return answer && (answer === "declined" ? { status: 200, body: { status: "DECLINED" } } : { status: 409, body: { status: "START_UNCONFIRMED" } });
  });
  // Refused for certain, and nothing was spent: the question is open as before.
  const stillOpen = { status: 422, body: { status: "NOT_STARTED", open: true } };
  phone("/confirm", async (req, pairing, actor) => {
    const yes = waitingYes(req.body);
    if (yes) {
      const consent = consentWithStart(botId, pairing, actor, yes);
      let given: boolean | undefined;
      try {
        const created = await untried(botId, actor, yes.updateId, true, () => createTelegramJob(telegramJobStore({
          botId, transaction: tenantTx, start: startWithLivePhone(pairing, actor, start(req.auth!)),
          consent: async tx => given = await consent(tx),
        }), yes.updateId));
        if (created === "open") return stillOpen;
        if (created === true) return { status: 201, body: { status: "STARTED" } };
      } catch (error) {
        if (error instanceof StartRefused) return stillOpen;
        throw error;
      }
      return given === false ? null : { status: 409, body: { status: "START_UNCONFIRMED" } };
    }
    const parsed = confirmSchema.safeParse(req.body);
    if (!parsed.success) return null;
    const { updateId } = parsed.data;
    const place = startPlace();
    const created = await untried(botId, actor, updateId, false, async () => {
      if (!await confirmTelegramJob(botId, pairing, actor, parsed.data, place)) return null;
      // The consent is already stored, so from here the answer is about the job
      // only. 422 is a certain refusal, 409 START_UNCONFIRMED: a run may exist.
      return createTelegramJob(telegramJobStore({
        botId, transaction: tenantTx, start: startWithLivePhone(pairing, actor, start(req.auth!)),
      }), updateId, true);
    }).finally(() => place.free());
    if (created === null) return null;
    if (created === "open") {
      if (req.get(keepsQuestionHeader) === "1") return stillOpen;
      // This phone takes the card away and tells the person to ask again. The first question ends here, or two would stand.
      return await endUntried(botId, actor, updateId)
        ? { status: 422, body: { status: "NOT_STARTED" } } : { status: 409, body: { status: "START_UNCONFIRMED" } };
    }
    if (created === true) return { status: 201, body: { status: "STARTED" } };
    const event = await tenantTx(tx => tx.telegramUpdate.findFirst({
      where: { tenantId: actor.tenantId, botId, updateId }, select: { outcome: true } }));
    return event?.outcome === "start_refused"
      ? { status: 422, body: { status: "NOT_STARTED" } } : { status: 409, body: { status: "START_UNCONFIRMED" } };
  });
  // An approval the person asked to decide from the chat. The same signed envelope as
  // /approvals/:id/paired/decide, checked by the same code; the chat adds nothing to it.
  phone("/decide", async (req, pairing, actor) => {
    const { updateId, ...rest } = decideSchema.parse(req.body);
    const choice = choiceSchema.parse(rest);
    if (process.env.PAIRED_PHONE_DECISIONS !== "true") return null;
    const decided = await telegramGate(telegramGateStore({ botId, transaction: pairing }), updateId,
      { actor, choice, shows: req.get(showsHeader) });
    if (!decided) {
      // Null is a refusal, which closes the message, or a failure, which leaves it open: that one may be tried again.
      const { tenantId, userId } = actor;
      const open = await tenantTx(tx => tx.telegramUpdate.findFirst({ where: { tenantId, botId, updateId, consumedAt: null,
        operation: choice.decision, link: { userId, revokedAt: null } }, select: { link: { select: { phoneSessionId: true } } } }));
      return open && await linkStands(pairing, { tenantId, userId, sessionId: open.link.phoneSessionId }) ? { status: 503, body: { error: "Try again" } } : null;
    }
    return { status: 200, body: { success: true, approvalId: decided.approvalId, actionHash: decided.actionHash, decision: decided.status } };
  });
  return r;
}
