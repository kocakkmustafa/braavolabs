import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { countWaiting } from "./waiting";

export const inboxRouter = Router();
inboxRouter.use(authMiddleware);

// GET /api/v1/inbox/waiting-count — what is waiting on this tenant's people, across all companies (BRA-240 PR-B).
// Read-only. The tenant comes from the session only; no query parameter is read.
inboxRouter.get("/waiting-count", async (req, res, next) => {
  try {
    const counts = await countWaiting(req.auth!.tenantId);
    res.setHeader("Cache-Control", "no-store");
    res.json(counts);
  } catch (err) { next(err); }
});
