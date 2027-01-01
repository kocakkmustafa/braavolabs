import { Router, type Request } from "express";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { listSkills, previewSkill, readSkill, removeSkill, shareSkill } from "./service";

// EKP-12, mounted at /api/v1/team-skills. 404 while TEAM_SKILLS is off.
//   GET  /?companyId=        → { canShare, skills: [{ name, version, description, sha256, sharedAt, author }] }
//   GET  /:name?companyId=   → { canShare, skill: { …, content, findings } }
//   POST /preview            { version, companyId, content } → { name, sha256, findings, replaces, confirmation, expiresAt, … }
//   POST /                   the same with { confirmed: true, confirmation, replaces: replaces.sha256 or null } → 201 { skill }
//   POST /:name/remove       { version, companyId, confirmed: true, sha256 } → { removed: true }
// Refusals with a code: 409 TEAM_SKILL_CHANGED, TEAM_SKILL_CONFIRM_AGAIN, TEAM_SKILL_UNCHANGED, TEAM_SKILLS_FULL;
// 422 TEAM_SKILL_INVALID with details.findings. `version` of a request is "team-skills.v1".
export const teamSkillsRouter = Router();

teamSkillsRouter.use((_req, res, next) => (process.env.TEAM_SKILLS === "true" ? next() : res.sendStatus(404)));
teamSkillsRouter.use(authMiddleware);
teamSkillsRouter.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

const actorOf = (req: Request) => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
const limited = rateLimit({ keyPrefix: "rl:team-skills", windowMs: 60_000, maxRequests: 60, identify: (req) => req.auth?.userId });

teamSkillsRouter.get("/", (req, res, next) => void listSkills(actorOf(req), req.query).then((out) => res.json(out)).catch(next));
teamSkillsRouter.get("/:name", (req, res, next) => void readSkill(actorOf(req), req.params.name, req.query).then((out) => res.json(out)).catch(next));
teamSkillsRouter.post("/preview", limited, (req, res, next) => void previewSkill(actorOf(req), req.body).then((out) => res.json(out)).catch(next));
teamSkillsRouter.post("/", limited, (req, res, next) => void shareSkill(actorOf(req), req.body).then((out) => res.status(201).json(out)).catch(next));
teamSkillsRouter.post("/:name/remove", limited, (req, res, next) => void removeSkill(actorOf(req), String(req.params.name), req.body).then((out) => res.json(out)).catch(next));
