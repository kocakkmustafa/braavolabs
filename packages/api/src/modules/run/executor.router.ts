import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { notificationLocaleFromHeader } from "../../lib/notificationLocale";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { computerIdFor, enrollCodeSchema, uuidSchema, type Actor } from "./executor-contract";
import { enrollmentCodeEnabled, enrollmentCodeTtlMs, sendEnrollmentCode } from "./enrollment-code";
import {
  abandonEffect, claimAssignment, enrollExecutor, executorContractEnabled, readOpenEffects, readSettlement,
  reportAssignment, revokeExecutor, settleEffect,
} from "./executor-dispatch";
import { releaseAssignedWork } from "./execution-gate";
import { requestEffectGrant } from "./execution-grant-request";
import { requestClick } from "./click-request";
import { computerOffers } from "./executor-worker";
import { computerLookEnabled } from "./computer-scope";
import { computerTargetEnabled, listComputers, renameComputer } from "./computer-target";
import { powerEventsEnabled, reportPower } from "./executor-power";
import { readStalls, stallEventsEnabled } from "./executor-stall";

// BRA-428 G21 executor transport, mounted at /api/v1/executor/v1. Every
// request carries the owner's access token (req.auth); every executor
// statement is additionally ES256 signed by the enrolled computer key.
// Tenant and user always come from req.auth, attempt bindings from server
// state, never from a body. 404 while EXECUTOR_CONTRACT (and its
// prerequisites) are off. Refusals are one generic 409 so a caller learns
// nothing about other tenants, computers or keys.
const actorOf = (req: Request): Actor => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
const refused = (res: Response) => res.status(409).json({ error: "refused" });
const noStore = (_req: Request, res: Response, next: NextFunction) => { res.set("Cache-Control", "private, no-store"); next(); };
const offerQuery = z.strictObject({ looks: z.literal("1").optional(), runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional() });
const stallQuery = z.strictObject({ computerId: uuidSchema.optional() });
const claimBody =z.object({ runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), stepId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
  .passthrough();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (h: Handler) => (req: Request, res: Response, next: NextFunction) => { h(req, res).catch(next); };

export function executorRouter() {
  const r = Router();
  r.use((_req, res, next) => (executorContractEnabled() ? next() : res.sendStatus(404)));
  r.use(authMiddleware, noStore, rateLimit({ keyPrefix: "rl:executor", windowMs: 60_000, maxRequests: 600,
    identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  r.post("/enroll", wrap(async (req, res) => {
    const out = await enrollExecutor(actorOf(req), req.body);
    if (out && "error" in out) return res.status(409).json(out);
    return out ? res.status(201).json(out) : refused(res);
  }));

  // EK1-06: the code for one key goes to the person's own verified address.
  r.post("/enroll/code", wrap(async (req, res) => {
    if (!enrollmentCodeEnabled()) return res.sendStatus(404);
    const b = enrollCodeSchema.safeParse(req.body);
    if (!b.success || b.data.computerId !== computerIdFor(actorOf(req), b.data.publicKey)) return refused(res);
    const out = await sendEnrollmentCode(actorOf(req), b.data.computerId, req.auth!.pushSessionId, notificationLocaleFromHeader(req.headers["accept-language"]));
    if (out === "limited") return res.status(429).json({ error: "Too many requests" });
    return out ? res.status(202).json({ expiresInSeconds: enrollmentCodeTtlMs / 1000 }) : refused(res);
  }));

  r.delete("/computers/:computerId", wrap(async (req, res) => {
    const out = await revokeExecutor(actorOf(req), String(req.params.computerId));
    if (out === "revoked") return res.json({ status: out });
    if (out === "conflict") return res.status(503).set("Retry-After", "1").json({ status: out });
    return refused(res);
  }));

  // KOD-02: the owner's computers and their names (computer-target.md). 404 while COMPUTER_TARGET is off.
  r.get("/computers", wrap(async (req, res) =>
    computerTargetEnabled() ? res.json(await listComputers(actorOf(req))) : res.sendStatus(404)));
  r.patch("/computers/:computerId", wrap(async (req, res) => {
    if (!computerTargetEnabled()) return res.sendStatus(404);
    const out = await renameComputer(actorOf(req), String(req.params.computerId), req.body);
    return out ? res.json(out) : refused(res);
  }));

  // Claimable attempts with the exact values the computer must sign.
  r.get("/offers", wrap(async (req, res) => {
    const q = offerQuery.safeParse(req.query);
    if (!q.success) return refused(res);
    const offers = await computerOffers(actorOf(req), q.data.runId, q.data.looks === "1");
    return res.json({ offers: offers.map(o => ({ ...o, attempt: o.attempt.toISOString() })) });
  }));

  // Body: { runId, stepId } plus the signed claim fields. The binding that
  // is verified is the server's current one for that step, never the body's.
  r.post("/claims", wrap(async (req, res) => {
    const parsed = claimBody.safeParse(req.body);
    if (!parsed.success) return refused(res);
    const { runId, stepId, ...signed } = parsed.data;
    const actor = actorOf(req);
    const offer = (await computerOffers(actor, runId, true)).find(o => o.stepId === stepId);
    if (!offer) return refused(res);
    const { about: _about, ...binding } = offer;
    const assignmentId = await claimAssignment(actor, { ...actor, ...binding }, signed);
    return assignmentId ? res.status(201).json({ assignmentId }) : refused(res);
  }));

  r.post("/reports", wrap(async (req, res) => (await reportAssignment(actorOf(req), req.body)
    ? res.json({ ok: true }) : refused(res))));

  // MOB-05: the assigned computer goes to sleep or is awake again. 404 while COMPUTER_SLEEP_EVENTS is off.
  r.post("/power", wrap(async (req, res) => {
    if (!powerEventsEnabled()) return res.sendStatus(404);
    return await reportPower(actorOf(req), req.body) ? res.json({ ok: true }) : refused(res);
  }));

  // The dispatched effect for the assigned computer, once the server has
  // dispatched it. 204 until then. With EXECUTION_GRANTS on (MOB-04 b, c) the
  // query is the signed `fetch` proof (computerId, keyId, connectionId,
  // issuedAtMs, signature) and the reply stays 204 until the owner's
  // phone-approved grant for this effect is consumed once for this computer
  // and connection; the work then carries `grant.startBy` and
  // `grant.startWithinMs`.
  r.get("/assignments/:assignmentId/effect", wrap(async (req, res) => {
    const query = req.query as Record<string, unknown>;
    if (!uuidSchema.safeParse(query.computerId).success) return refused(res);
    const work = await releaseAssignedWork(actorOf(req), String(req.params.assignmentId), query);
    return work ? res.json(work) : res.sendStatus(204);
  }));

  // MOB-04 c: the owner's live desktop or CLI host asks for the phone
  // execution grant of this assignment's dispatched effect (owner pairing
  // handle required). 201 once sent to the owner's one verified phone.
  r.post("/assignments/:assignmentId/grant", wrap(async (req, res) => {
    const out = await requestEffectGrant(req, String(req.params.assignmentId));
    if (out && "error" in out) return res.status(409).json(out);
    return out ? res.status(201).json(out) : refused(res);
  }));

  // BIL-02: a click an agent asked for. The computer that claimed the look names its picture; the
  // owner's phone is asked about the agent's point on it. 404 while COMPUTER_ACTIONS is off.
  r.post("/assignments/:assignmentId/click", wrap(async (req, res) => {
    if (process.env.COMPUTER_ACTIONS !== "true") return res.sendStatus(404);
    const out = await requestClick(req, String(req.params.assignmentId));
    return out ? res.status(201).json(out) : refused(res);
  }));

  // BIL-02: the answer of the computer that claimed a look (docs/computer-look.md). 404 while COMPUTER_LOOK is off.
  r.post("/assignments/:assignmentId/seen", wrap(async (req, res) => {
    if (process.env.COMPUTER_ACTIONS !== "true" || !computerLookEnabled()) return res.sendStatus(404);
    const { receiveSight } = await import("./computer-picture");
    return await receiveSight(actorOf(req), String(req.params.assignmentId), req.body) ? res.status(201).json({ ok: true }) : refused(res);
  }));

  r.post("/settlements", wrap(async (req, res) => {
    const out = await settleEffect(actorOf(req), req.body);
    return out ? res.json(out) : refused(res);
  }));

  // BIL-01 p: the owner's current computer stalls (docs/computer-stall-events.md).
  // 404 while COMPUTER_STALL_EVENTS is off; poll, raise on a new id, clear when gone.
  r.get("/stalls", wrap(async (req, res) => {
    if (!stallEventsEnabled()) return res.sendStatus(404);
    const q = stallQuery.safeParse(req.query);
    if (!q.success) return refused(res);
    const out = await readStalls(actorOf(req), q.data.computerId);
    return out ? res.json(out) : refused(res);
  }));

  // EK2-04: the owner's unsettled effects of one run, to release one by its id and hash (abandon below).
  r.get("/effects", wrap(async (req, res) => {
    const q = z.strictObject({ runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).safeParse(req.query);
    // null is a database conflict, not "nothing open": the caller asks again.
    const effects = q.success ? await readOpenEffects(actorOf(req), q.data.runId) : null;
    return effects ? res.json({ effects }) : refused(res);
  }));

  r.get("/effects/:effectId", wrap(async (req, res) => {
    const out = await readSettlement(actorOf(req), String(req.params.effectId));
    return out ? res.json(out) : res.sendStatus(404);
  }));

  r.post("/effects/:effectId/abandon", wrap(async (req, res) => {
    const out = await abandonEffect(actorOf(req), String(req.params.effectId), req.body);
    return out ? res.json(out) : refused(res);
  }));

  return r;
}
