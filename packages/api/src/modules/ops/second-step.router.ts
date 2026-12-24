/**
 * /ops/second-step: support removes the second step of a person who lost the device and the recovery codes
 * (docs/runbooks/second-step-lost.md). 404 while SECOND_STEP_SIGN_IN is off. Platform admins only, the person is named
 * by e-mail in the body, as in account-closure.router.ts.
 */
import { createHash } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { isPlatformAdminEmail } from "../../lib/platform-admin";
import { secondStepEnabled } from "../../lib/second-step";
import { runWithTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { systemScope } from "../../middleware/system-scope";
import { removeForLostDevice } from "../auth/second-step";
import { email, platformAdmin, reference, subjectOf } from "./account-closure.router";

export const secondStepOpsRouter: Router = Router();

const removeBody = z.object({ email, reference, confirm: z.literal("REMOVE") }).strict();
const enabled: RequestHandler = (_req, _res, next) => next(secondStepEnabled() ? undefined : new AppError(404, "Not found"));
const limiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:auth:second-step-removal", identify: (req) => req.auth?.userId });

secondStepOpsRouter.post("/remove", enabled, systemScope("route:ops-second-step"), platformAdmin, limiter, async (req, res, next) => {
  try {
    const body = removeBody.parse(req.body);
    // One stolen admin session must not open the next admin account.
    if (isPlatformAdminEmail(body.email)) throw new AppError(409, "The second step of a platform admin cannot be removed here");
    const subject = await subjectOf(body.email);
    const decidedBy = createHash("sha256").update(req.auth!.userId).digest("hex");
    res.json(await runWithTenant(subject.tenantId, () => removeForLostDevice(subject, { reference: body.reference, decidedBy })));
  } catch (err) { next(err); }
});
