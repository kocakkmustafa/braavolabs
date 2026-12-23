/**
 * /ops/account-closures: support closes the account of a person under 18 (docs/runbooks/account-closure.md).
 *
 * 404 while ACCOUNT_CLOSURE is off. Platform admins only (MARKETPLACE_ADMIN_EMAILS, verified e-mail); everyone
 * else, an owner included, gets the same 403 whether or not the e-mail exists. The person is named by e-mail in
 * the BODY, never in a URL. No field takes an age or a birth date, and unknown fields are refused.
 *
 * The routes start tenant-less because the person is in another workspace than the admin. The admin is checked in
 * the admin's own tenant; everything about the person runs in the person's tenant.
 */
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { accountClosureEnabled } from "../../lib/account-closure";
import { prisma } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { systemScope } from "../../middleware/system-scope";
import { checkClosure, closeAccount, reopenAccount, type Subject } from "../user/account-closure";
import { isPlatformAdminEmail } from "./router";

export const accountClosureRouter: Router = Router();

const email = z.string().trim().toLowerCase().email().max(320);
/** The support case, for example SUP-2041. Capitals, digits and dashes only, so no name or address fits in. */
const reference = z.string().regex(/^[A-Z0-9-]{4,40}$/);
const checkBody = z.object({ email }).strict();
const closeBody = z.object({ email, reference, confirm: z.literal("CLOSE"), newOwnerEmail: email.optional() }).strict();
const reopenBody = z.object({ email, reference, confirm: z.literal("REOPEN") }).strict();

const enabled: RequestHandler = (_req, _res, next) => next(accountClosureEnabled() ? undefined : new AppError(404, "Not found"));

/** Signs the admin in without leaving their tenant bound to what follows. */
const platformAdmin: RequestHandler = async (req, res, next) => {
  try {
    let signedIn = false;
    await authMiddleware(req, res, () => { signedIn = true; });
    if (!signedIn) return; // answered by authMiddleware
    const { userId, tenantId } = req.auth!;
    const me = await runWithTenant(tenantId, async () =>
      prisma.user.findFirst({ where: { id: userId, tenantId }, select: { email: true, emailVerifiedAt: true } }));
    if (!me?.emailVerifiedAt || !isPlatformAdminEmail(me.email)) throw new AppError(403, "Restricted to platform admins");
    res.set("Cache-Control", "no-store");
    next();
  } catch (err) { next(err); }
};

const limiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:account-closure", identify: (req) => req.auth?.userId });

/** E-mail is unique over all workspaces; this one read finds which workspace the person is in. */
async function subjectOf(address: string): Promise<Subject> {
  const user = await prisma.user.findUnique({ where: { email: address }, select: { id: true, tenantId: true } });
  if (!user) throw new AppError(404, "No account with this e-mail");
  return { userId: user.id, tenantId: user.tenantId };
}

accountClosureRouter.post("/check", enabled, systemScope("route:ops-account-closure"), platformAdmin, limiter, async (req, res, next) => {
  try {
    const subject = await subjectOf(checkBody.parse(req.body).email);
    res.json(await runWithTenant(subject.tenantId, () => checkClosure(subject)));
  } catch (err) { next(err); }
});

accountClosureRouter.post("/", enabled, systemScope("route:ops-account-closure"), platformAdmin, limiter, async (req, res, next) => {
  try {
    const body = closeBody.parse(req.body);
    if (isPlatformAdminEmail(body.email)) throw new AppError(409, "A platform admin cannot be closed here");
    const subject = await subjectOf(body.email);
    res.json(await runWithTenant(subject.tenantId, () => closeAccount(subject, {
      reference: body.reference, adminId: req.auth!.userId, newOwnerEmail: body.newOwnerEmail,
    })));
  } catch (err) { next(err); }
});

accountClosureRouter.post("/reopen", enabled, systemScope("route:ops-account-closure"), platformAdmin, limiter, async (req, res, next) => {
  try {
    const body = reopenBody.parse(req.body);
    const subject = await subjectOf(body.email);
    res.json(await runWithTenant(subject.tenantId, () => reopenAccount(subject, { reference: body.reference, adminId: req.auth!.userId })));
  } catch (err) { next(err); }
});
