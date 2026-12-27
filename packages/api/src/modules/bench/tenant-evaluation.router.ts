/**
 * GOZ-10: /api/v1/bench/evaluations — a customer's own evaluations, on their
 * own key. Mounted inside benchRouter before the public `/:slug`. Unless
 * BENCH_TENANT_EVAL and PROVIDER_SPEND_CAP are both "true" a request passes on
 * to the public routes, as if this router did not exist.
 *
 * The service is loaded on first use: the public bench routes do not need the
 * agent loop behind it.
 */
import { paidOnce } from "../../middleware/paid-once";
import { Router } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { rateLimit } from "../../middleware/rateLimit";
import { AppError } from "../../middleware/error";
import { assertSeat } from "../team-seats/gate";
import { isSafeModelName } from "../company/model-mode-settings";
import { profileFields, profileKey } from "./bench-profile";
import { BENCH_MAX_COST_CAP_USD } from "./bench-run-status";
import { BUILTIN_SUITES } from "./suites";

export const tenantEvaluationRouter = Router();

const target = {
  provider: z.enum(["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN",
    "CEREBRAS", "ZHIPU", "OLLAMA", "LMSTUDIO", "CUSTOM"]),
  model: z.string().refine(isSafeModelName, "Invalid model name"),
};
const suite = z.string().refine(s => BUILTIN_SUITES.some(b => b.slug === s), "Unknown bench suite");
const companyId = z.string().min(1).max(100);
const bodySchema = z.object({
  companyId, suite,
  selections: z.array(z.object({ ...target, ...profileFields }).strict()).min(1).max(3),
  judge: z.object(target).strict(),
  // Required: the person states what this may cost before anything runs.
  maxCostUsd: z.number().min(0.01).max(BENCH_MAX_COST_CAP_USD),
}).strict().refine(b => new Set(b.selections.map(profileKey)).size === b.selections.length, "Duplicate selections");
const listQuery = z.object({ companyId, suite }).strict();

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const out = schema.safeParse(value);
  if (!out.success) throw new AppError(400, "Invalid request");
  return out.data;
}

const limiter = rateLimit({ windowMs: 60 * 60 * 1000, maxRequests: 10, keyPrefix: "rl:bench:evaluation" });

tenantEvaluationRouter.use((_req, _res, next) => {
  const on = process.env.BENCH_TENANT_EVAL === "true" && process.env.PROVIDER_SPEND_CAP === "true";
  if (on) next();
  else next("router");
});
tenantEvaluationRouter.use(authMiddleware);
tenantEvaluationRouter.use(requirePermission("settings:ai-config"), (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

tenantEvaluationRouter.post("/", paidOnce("bench.evaluation", { idsOnly: true }), limiter, async (req, res, next) => {
  try {
    await assertSeat(req.auth!.tenantId, req.auth!.userId); // EK4-04 (TEAM_SEATS): this asks a model
    const body = parse(bodySchema, req.body);
    const { startEvaluation } = await import("./tenant-evaluation");
    const { evaluationId } = await startEvaluation(req.auth!, body);
    res.status(202).json({ evaluationId });
  } catch (err) { next(err); }
});

tenantEvaluationRouter.get("/", async (req, res, next) => {
  try {
    const q = parse(listQuery, req.query);
    const { evaluationOverview } = await import("./tenant-evaluation");
    res.json(await evaluationOverview(req.auth!, q.companyId, q.suite));
  } catch (err) { next(err); }
});

tenantEvaluationRouter.get("/:evaluationId", async (req, res, next) => {
  try {
    const id = parse(z.string().uuid(), req.params.evaluationId);
    const { readEvaluation } = await import("./tenant-evaluation");
    res.json(await readEvaluation(req.auth!, id));
  } catch (err) { next(err); }
});
