/**
 * Public bench router. No auth — the leaderboard is publicly
 * readable so the marketing site at /bench can lean on it.
 *
 * Admin endpoint (`POST /run`) is gated by MARKETPLACE_ADMIN_EMAILS
 * + an environment-supplied bench worker token so unattended
 * automation can fire weekly runs from CI without surfacing a
 * password to the world.
 */

import { Router } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { systemScope } from "../../middleware/system-scope";
import { prisma } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { runBenchSuite } from "./bench.service";
import { profileFields, profileKey, recordedJudge, recordedProfile } from "./bench-profile";
import { rubricHash } from "./bench-rubric";
import { tenantEvaluationRouter } from "./tenant-evaluation.router";
import { historySeries, loadHistory } from "./bench-history";
import { BENCH_MAX_COST_CAP_USD, BENCH_RUN_STATUS } from "./bench-run-status";
import crypto from "node:crypto";

export const benchRouter = Router();

const PROVIDERS = [
  "ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER",
  "DEEPSEEK", "KIMI", "QWEN", "OLLAMA", "LMSTUDIO",
] as const;

benchRouter.get("/", systemScope("route:bench-public"), async (_req, res, next) => {
  try {
    const suites = await prisma.benchSuite.findMany({
      where: { isPublic: true },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        slug: true,
        name: true,
        description: true,
        maxScorePerTask: true,
        tasks: true,
      },
    });
    // For each suite, return the latest one run per (provider, model, role, effort)
    // so the leaderboard reflects only the most recent comparable
    // result. Computed in JS to keep the SQL portable.
    const out = [];
    for (const { tasks, ...s } of suites) {
      const current = rubricHash(tasks, s.maxScorePerTask);
      const runs = await prisma.benchRun.findMany({
        // FAILED/SKIPPED rows (score 0) never reach the public ranking.
        where: { suiteId: s.id, status: BENCH_RUN_STATUS.COMPLETED },
        orderBy: { ranAt: "desc" },
        take: 200,
        select: {
          id: true,
          provider: true,
          model: true,
          scoresByTask: true,
          scoreNormalised: true,
          costUsd: true,
          durationMs: true,
          ranAt: true,
          rubricHash: true,
        },
      });
      // GOZ-10: the recorded judge is part of the ranking key and shown, so a
      // self-judged score is never presented as comparable to another judge's.
      // Scores of different questions or scoring rules are not one ranking: as soon as a run of
      // today's rubric exists, only those are ranked. Until then the older runs stay as they were.
      const sameTest = runs.filter(r => current && r.rubricHash === current);
      const rows = (sameTest.length ? sameTest : runs).map(({ scoresByTask, rubricHash: _used, ...row }) => {
        const judge = recordedJudge(scoresByTask);
        return { ...row, ...recordedProfile(scoresByTask, s.maxScorePerTask), judge: judge ? (JSON.parse(judge) as string[]).join("/") : null };
      });
      const latestByKey = new Map<string, typeof rows[number]>();
      for (const row of rows) {
        const key = JSON.stringify([profileKey(row), row.judge]);
        if (!latestByKey.has(key)) latestByKey.set(key, row);
      }
      const leaderboard = Array.from(latestByKey.values()).sort(
        (a, b) => b.scoreNormalised - a.scoreNormalised,
      );
      out.push({ ...s, leaderboard });
    }
    res.json(out);
  } catch (err) { next(err); }
});

// GOZ-10: a customer's own evaluations (authenticated, switch OFF by default); before the public /:slug.
benchRouter.use("/evaluations", tenantEvaluationRouter);

// GOZ-10: public history of one suite × provider × model, newest first, each
// run with its recorded profile, judge and delta to the previous comparable run.
const historyQuery = z.object({
  provider: z.enum(PROVIDERS),
  model: z.string().min(1).max(200),
}).strict();

benchRouter.get("/:slug/history", systemScope("route:bench-public"), async (req, res, next) => {
  try {
    const q = historyQuery.safeParse(req.query);
    if (!q.success) throw new AppError(400, "Invalid request");
    const suite = await prisma.benchSuite.findUnique({ where: { slug: req.params.slug } });
    if (!suite || !suite.isPublic) throw new AppError(404, "Suite not found");
    const runs = await loadHistory(suite.id, q.data.provider, q.data.model);
    res.json({ suite: suite.slug, runs: historySeries(runs, suite.maxScorePerTask) });
  } catch (err) { next(err); }
});

benchRouter.get("/:slug", systemScope("route:bench-public"), async (req, res, next) => {
  try {
    const suite = await prisma.benchSuite.findUnique({ where: { slug: req.params.slug } });
    if (!suite || !suite.isPublic) throw new AppError(404, "Suite not found");
    const runs = await prisma.benchRun.findMany({
      where: { suiteId: suite.id, status: BENCH_RUN_STATUS.COMPLETED },
      orderBy: { ranAt: "desc" },
      take: 200,
      omit: { rubricHash: true },
    });
    res.json({ suite, runs });
  } catch (err) { next(err); }
});

// Operator-gated run trigger. Two acceptable creds:
//   1. Authenticated request from an email in MARKETPLACE_ADMIN_EMAILS
//   2. `X-Bench-Worker-Token` header matching BENCH_WORKER_TOKEN env
//      (for the weekly CI cron — no session required)
const runSchema = z.object({
  suiteSlug: z.string().min(1).max(120),
  provider: z.enum(PROVIDERS),
  model: z.string().min(1).max(200),
  notes: z.string().max(400).optional(),
  // GOZ-10: executed profile and evaluation cost cap.
  ...profileFields,
  judge: z.object({ provider: z.enum(PROVIDERS), model: z.string().min(1).max(200) }).strict().optional(),
  maxCostUsd: z.number().min(0).max(BENCH_MAX_COST_CAP_USD).optional(),
});

benchRouter.post("/run", systemScope("route:bench-public"), async (req, res, next) => {
  try {
    // Worker token path — constant-time compare against env.
    const presented = req.headers["x-bench-worker-token"];
    const expected = process.env.BENCH_WORKER_TOKEN;
    if (typeof presented === "string" && expected && presented.length === expected.length) {
      const ok = crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
      if (ok) {
        const body = runSchema.parse(req.body);
        const result = await runBenchSuite(body);
        res.json(result);
        return;
      }
    }

    // Admin path — fall through to the auth middleware.
    return authMiddleware(req, res, async () => {
      try {
        const adminEmails = (process.env.MARKETPLACE_ADMIN_EMAILS ?? "")
          .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
        const me = await prisma.user.findUnique({ where: { id: req.auth!.userId }, select: { email: true } });
        if (!me || !adminEmails.includes(me.email.toLowerCase())) {
          throw new AppError(403, "Bench runs are restricted to platform admins");
        }
        const body = runSchema.parse(req.body);
        const result = await runBenchSuite(body);
        res.json(result);
      } catch (err) { next(err); }
    });
  } catch (err) { next(err); }
});
