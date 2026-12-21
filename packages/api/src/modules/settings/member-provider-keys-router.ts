/**
 * EKP-03 (BRA-453) — a member registers or revokes their OWN provider key for
 * one team. Behind MEMBER_PROVIDER_KEYS (OFF: every route answers 404).
 *
 * Trust: the path names only the team and the provider. Tenant and user come
 * from the verified session; the membership id is read from the database in
 * the same transaction as the write (services/member-provider-key). No body
 * field can name another member, and administrators get no extra authority.
 * Responses never carry key material; errors are one fixed message.
 *
 * Access is cut when membership is removed: member_provider_keys cascades with
 * company_members, and the run path re-reads the current membership under lock.
 */
import { Router, type Request } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import {
  listOwnMemberProviders,
  registerOwnMemberProviderKey,
  MEMBER_PROVIDERS,
  type MemberProvider,
} from "../../services/member-provider-key";

export const memberProviderKeysEnabled = () => process.env.MEMBER_PROVIDER_KEYS === "true";

const providerParam = z.enum(MEMBER_PROVIDERS);
const putBody = z.object({ apiKey: z.string().min(1).max(8192) }).strict();
const UNAVAILABLE = "Member credential unavailable";

export const memberProviderKeysRouter = Router();
memberProviderKeysRouter.use((_req, _res, next) => {
  // Flag OFF: indistinguishable from an unmounted path.
  if (!memberProviderKeysEnabled()) return next(new AppError(404, "Not found"));
  next();
});
memberProviderKeysRouter.use(authMiddleware);
memberProviderKeysRouter.use(rateLimit({
  windowMs: 60_000, maxRequests: 20, keyPrefix: "rl:member-provider-keys",
  identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined,
}));

function session(req: Request) {
  if (!req.auth) throw new AppError(401, "Unauthorized");
  const { tenantId, userId } = req.auth;
  return { tenantId, userId };
}

function provider(req: Request): MemberProvider {
  const parsed = providerParam.safeParse(req.params.provider);
  if (!parsed.success) throw new AppError(404, UNAVAILABLE);
  return parsed.data;
}

// GET /api/v1/member-provider-keys/:companyId → { providers: [...] } (own membership only)
memberProviderKeysRouter.get("/:companyId", async (req, res, next) => {
  try {
    const providers = await listOwnMemberProviders(session(req), req.params.companyId as string)
      .catch(() => { throw new AppError(404, UNAVAILABLE); });
    res.json({ providers });
  } catch (err) { next(err); }
});

// PUT /api/v1/member-provider-keys/:companyId/:provider { apiKey } → 204
memberProviderKeysRouter.put("/:companyId/:provider", async (req, res, next) => {
  try {
    const p = provider(req);
    const body = putBody.safeParse(req.body ?? {});
    if (!body.success) throw new AppError(400, UNAVAILABLE);
    await registerOwnMemberProviderKey(session(req), { companyId: req.params.companyId as string, provider: p }, body.data.apiKey)
      .catch(() => { throw new AppError(404, UNAVAILABLE); });
    res.status(204).end();
  } catch (err) { next(err); }
});

// DELETE /api/v1/member-provider-keys/:companyId/:provider → 204 (idempotent for a current member)
memberProviderKeysRouter.delete("/:companyId/:provider", async (req, res, next) => {
  try {
    const p = provider(req);
    await registerOwnMemberProviderKey(session(req), { companyId: req.params.companyId as string, provider: p }, null)
      .catch(() => { throw new AppError(404, UNAVAILABLE); });
    res.status(204).end();
  } catch (err) { next(err); }
});
