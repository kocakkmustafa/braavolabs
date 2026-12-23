// MAL-02 pre-run cost quote and consent on real PostgreSQL (owner and the
// restricted aicos_app role when TEST_RUNTIME_DATABASE_URL is set).
// (1) The quote reads only the caller tenant's provider rows under RLS and
//     turns a risky provider (tenant link or member key) into "unverified".
// (2) Consent gate on the real router: no Run and no quota before consent.
// (3) The claim behind "verified": under PROVIDER_SPEND_CAP a task budget
//     (job maxUsd) refuses a metered call whose worst case does not fit,
//     before anything is sent. Synthetic provider only: fetch is mocked.
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { Router } from "express";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async (original) => ({
  ...(await original<typeof import("../../lib/ssrf")>()),
  safeExternalFetch: dispatch,
}));
vi.mock("../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn().mockResolvedValue("job-1"),
  registerSchedule: vi.fn(),
  removeSchedule: vi.fn(),
}));

const reply = () => async () =>
  new Response(
    JSON.stringify({
      model: "deepseek-chat",
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

function handler(router: Router, method: string, path: string) {
  // biome-ignore lint/suspicious/noExplicitAny: express internals in a test
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void>;
}

async function call(path: string, tenantId: string, userId: string, pipelineId: string, body: unknown) {
  const { pipelineRouter } = await import("../../modules/pipeline/router");
  const h = handler(pipelineRouter, "post", path);
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
  let err: { statusCode?: number; code?: string; details?: { quote?: Record<string, unknown> } } | undefined;
  await runWithTenant(tenantId, () =>
    h({ auth: { tenantId, userId, role: "owner" }, params: { id: pipelineId }, body, query: {}, headers: {} }, res, (e) => {
      err = e as typeof err;
    }),
  );
  return { res, err };
}

async function seedMember(db: ReturnType<typeof makeClient>, label: string) {
  const seed = await seedTenant(db, label);
  const userId = randomUUID();
  await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
  const member = await db.companyMember.create({
    data: { tenantId: seed.tenantId, userId, companyId: seed.companyId, role: "OWNER" },
  });
  await db.pipeline.update({
    where: { id: seed.pipelineId },
    data: { steps: [{ name: "s1", agentRole: "test", order: 0 }] as never },
  });
  return { ...seed, userId, membershipId: member.id };
}

describe.skipIf(!hasTestDb)("MAL-02 run cost quote and consent (PG)", () => {
  it("quotes from the caller tenant's own provider rows only; risky rows make it unverified", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const db = makeClient();
    const a = await seedMember(db, "mal02a");
    const b = await seedMember(db, "mal02b");
    try {
      await db.userAIConfig.create({
        data: {
          tenantId: a.tenantId,
          provider: "ANTHROPIC",
          model: "claude-sonnet-5-5",
          encryptedApiKey: "synthetic-not-a-key",
          isDefault: true,
        },
      });
      // Another tenant's risky providers must not leak into A's quote.
      await db.userAIConfig.create({ data: { tenantId: b.tenantId, provider: "CUSTOM", model: "x", isDefault: true } });
      await db.memberProviderKey.create({
        data: { tenantId: b.tenantId, membershipId: b.membershipId, provider: "DEEPSEEK", ciphertext: "v4:synthetic-not-a-key" },
      });
      const q1 = await call("/:id/cost-quote", a.tenantId, a.userId, a.pipelineId, { budget: { maxUsd: 2 } });
      expect(q1.err).toBeUndefined();
      expect((q1.res.body as { quote: unknown }).quote).toMatchObject({
        status: "verified",
        upperBoundUsd: "2.000000",
        unverifiedReasons: [],
      });
      const qb = await call("/:id/cost-quote", b.tenantId, b.userId, b.pipelineId, { budget: { maxUsd: 2 } });
      expect((qb.res.body as { quote: unknown }).quote).toMatchObject({
        status: "unverified",
        upperBoundUsd: null,
        unverifiedReasons: ["provider-custom-endpoint-unmetered", "provider-deepseek-output-may-exceed-max-tokens"],
      });
      // A member key in A for a risky provider changes A's quote.
      await db.memberProviderKey.create({
        data: { tenantId: a.tenantId, membershipId: a.membershipId, provider: "DEEPSEEK", ciphertext: "v4:synthetic-not-a-key" },
      });
      const q2 = await call("/:id/cost-quote", a.tenantId, a.userId, a.pipelineId, { budget: { maxUsd: 2 } });
      expect((q2.res.body as { quote: unknown }).quote).toMatchObject({ status: "unverified", upperBoundUsd: null });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [a.tenantId, b.tenantId]);
      await db.$disconnect();
    }
  }, 120000);

  it("flag on: no Run and no quota claim without consent; matching consent starts and records it", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("RUN_COST_CONSENT", "true");
    const db = makeClient();
    const a = await seedMember(db, "mal02c");
    try {
      const body = { budget: { maxUsd: 3 } };
      const refused = await call("/:id/run", a.tenantId, a.userId, a.pipelineId, body);
      expect(refused.err).toMatchObject({ statusCode: 409, code: "cost-consent-required" });
      const quote = refused.err?.details?.quote as { quoteId: string; upperBoundUsd: string | null };
      expect(quote.upperBoundUsd).toBe("3.000000");
      expect(await db.run.count({ where: { tenantId: a.tenantId } })).toBe(0);
      expect(await db.usageMeter.count({ where: { tenantId: a.tenantId } })).toBe(0);
      const zero = await call("/:id/run", a.tenantId, a.userId, a.pipelineId, {
        ...body,
        costConsent: { quoteId: quote.quoteId, upperBoundUsd: "0.000000" },
      });
      expect(zero.err).toMatchObject({ statusCode: 409, code: "cost-consent-stale" });
      expect(await db.run.count({ where: { tenantId: a.tenantId } })).toBe(0);
      const ok = await call("/:id/run", a.tenantId, a.userId, a.pipelineId, {
        ...body,
        costConsent: { quoteId: quote.quoteId, upperBoundUsd: quote.upperBoundUsd },
      });
      expect(ok.err).toBeUndefined();
      expect(ok.res.statusCode).toBe(201);
      const run = await db.run.findFirstOrThrow({ where: { tenantId: a.tenantId }, select: { id: true, jobBudget: true } });
      expect(run.jobBudget).toMatchObject({ maxUsd: 3 });
      expect(await db.runCostConsent.findMany({ where: { tenantId: a.tenantId } })).toMatchObject([
        { runId: run.id, userId: a.userId, quoteId: quote.quoteId, status: "verified" },
      ]);
      const log = await db.activityLog.findFirstOrThrow({ where: { tenantId: a.tenantId, action: "run.start", resourceId: run.id } });
      expect((log.details as { costConsent?: unknown }).costConsent).toEqual({
        quoteId: quote.quoteId,
        upperBoundUsd: "3.000000",
        status: "verified",
      });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [a.tenantId]);
      await db.$disconnect();
    }
  }, 120000);

  it("under the cap flag a task budget refuses a call whose worst case does not fit, before sending", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const db = makeClient();
    const seed = await seedTenant(db, "mal02d");
    try {
      const { tenantId, companyId } = seed;
      await db.userAIConfig.create({
        data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: "synthetic-not-a-key", isDefault: true },
      });
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const { runAgentLoop } = await import("../../modules/agent/claude");
      const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
      const attempt = async (maxUsd: number) => {
        const claimAt = new Date();
        const runId = await seedRun(db, seed, "RUNNING");
        await db.run.update({ where: { id: runId }, data: { jobBudget: { maxUsd, warnRatio: 0.8 } } });
        const step = await db.runStep.create({
          data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt },
        });
        const gov = {
          tenantId,
          companyId,
          runId,
          runStepId: step.id,
          claimStartedAt: claimAt,
          providerAuthority: tenantKeyProviderAuthority(),
        };
        return runWithoutTenant("worker:pipeline-runs", () =>
          runAgentLoop({
            systemPrompt: "test",
            userMessage: "hello",
            toolNames: [],
            tenantId,
            maxTurns: 1,
            maxTokens: 20_000,
            budgetUsd: 1, // loop allowance fixed: only the job budget varies
            aiConfigOverride: { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" },
            overrideSource: "byok-default",
            govContext: gov,
          }),
        );
      };
      // Worst case of one call (20,000 output tokens at 2x list) is above 0.01 USD.
      dispatch.mockReset().mockImplementation(reply());
      await expect(attempt(0.01)).rejects.toThrow(/Provider spend blocked: job$/);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await db.spendHold.count({ where: { tenantId } })).toBe(0);
      // A budget that fits the worst case lets exactly one call through and holds it.
      await attempt(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await db.spendHold.count({ where: { tenantId, state: "settled" } })).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [seed.tenantId]);
      await db.$disconnect();
    }
  }, 120000);
});
