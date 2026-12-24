import { Router } from "express";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { codeJobPipeline, codeJobSchema, codeJobTemplates, codeJobWork } from "../run/code-job";
import { computerTargetEnabled } from "../run/computer-target";
import { computerWork } from "../run/computer-task";
import { assertSeatToAutomate } from "../team-seats/gate";
import { assertNoReservedStepNames } from "./reserved-step-names";

/** KOD-02: the one place that writes a job for the person's own computer (../run/code-job.md). 404 while COMPUTER_TARGET is off. */
export const codeJobsRouter = Router();
codeJobsRouter.use(authMiddleware);
codeJobsRouter.use((_req, _res, next) => next(computerTargetEnabled() ? undefined : new AppError(404, "Not found")));

codeJobsRouter.get("/templates", (_req, res) => {
  res.json({ templates: codeJobTemplates });
});

codeJobsRouter.post("/", async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const job = codeJobSchema.parse(req.body);
    const company = await prisma.company.findFirst({
      where: { id: job.companyId, ...memberCompany(req.auth!) },
      select: { id: true, agents: { select: { role: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1 } },
    });
    if (!company) throw new AppError(404, "Company not found");
    await assertSeatToAutomate(req.auth!, { trigger: "MANUAL", enabled: true });
    const work = codeJobWork(job);
    // The runner writes every step to an agent of the company, also one that a computer does.
    const agent = company.agents[0];
    if (!agent) throw new AppError(409, "Add an agent to this company first: the job is written to its name.", undefined, "CODE_JOB_AGENT");
    assertNoReservedStepNames([{ name: job.name }]);
    const data = codeJobPipeline(job, work, agent.role);
    const pipeline = await tenantTx(async (tx) => {
      const row = await tx.pipeline.create({ data, select: { id: true, name: true, steps: true, pipelineType: true } });
      await tx.activityLog.create({ data: { tenantId, actor: userId, action: "pipeline.create", resource: "pipeline", resourceId: row.id, details: { codeJob: job.template } } });
      return row;
    });
    res.status(201).json({ id: pipeline.id, name: pipeline.name, computerWork: computerWork(pipeline) });
  } catch (err) { next(err); }
});
