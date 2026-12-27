/**
 * R3-REASONS: one text, two reasons. What the text cannot say stands in a record beside it, or follows from what was paid.
 * Persistence is synthetic: the rows written here are the rows read back.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: [] as any[], create: vi.fn(), findMany: vi.fn(), run: vi.fn() }));
vi.mock("../../lib/db", () => ({ prisma: {
  activityLog: { create: db.create, findMany: db.findMany, findFirst: vi.fn(async () => null) },
  run: { findFirst: db.run },
} }));
vi.mock("../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

import { ScopeStopError } from "../pipeline/scope-stop-guard";
import { runJobBudgetCheck } from "../governance/engine";
import { installRefusal } from "../marketplace/connector-spend-store";
import { TeamModelDenied } from "../../services/team-model-policy";
import { markRefusal, markThrown, readRefusalMarks } from "./refusal-mark";
import { runCascade } from "../../lib/cascade";
import { CONNECTOR_CAP_GONE, errorReasonField, refusalReason, thrownReason, triedBefore, withRiskReason, withStepReasons } from "./refusal-reason";

const at = { tenantId: "tenant-1", resource: "run", resourceId: "run-1" } as const;
const STOPPED = "Global stop is engaged (company)";
const stopAfterSend = () => Object.assign(new ScopeStopError(STOPPED), { afterSend: true });

beforeEach(() => {
  db.rows = [];
  db.create.mockReset().mockImplementation(async ({ data }: any) => { db.rows.unshift(data); return data; });
  db.findMany.mockReset().mockImplementation(async ({ where }: any) => db.rows.filter(r =>
    r.tenantId === where.tenantId && r.resource === where.resource && r.resourceId === where.resourceId && where.action.in.includes(r.action)));
  db.run.mockReset();
});

describe("a job budget that is used up after the work", () => {
  const run = { id: "run-1", jobBudget: { maxUsd: 0.5 }, budgetUsd: null, tenantId: "tenant-1", workspaceId: null, retryCount: 0, startedAt: null, steps: [],
    pipeline: { company: { id: "co-1", tenantId: "tenant-1" } } };

  it("the last check says that the work ran; the text is the old one", async () => {
    db.run.mockResolvedValue(run);
    const verdict = await runJobBudgetCheck("run-1", "tenant-1", 0.6, undefined, { finalCheck: true });
    expect(verdict.allowed).toBe(false);
    expect(refusalReason(verdict.reason)?.code).toBe("JOB_BUDGET_EXHAUSTED");
    const marks = await readRefusalMarks(at, [verdict.reason]);
    expect(errorReasonField(verdict.reason, marks, { paid: true })).toEqual({ errorReason: { code: "JOB_BUDGET_OVER_AFTER_WORK", params: { limit: "usd" } } });
    expect(withRiskReason(db.rows.find(r => r.action === "governance.job_budget"))).toMatchObject({ errorReason: { code: "JOB_BUDGET_OVER_AFTER_WORK" } });
  });

  it("a check before the next step keeps its code", async () => {
    db.run.mockResolvedValue(run);
    const verdict = await runJobBudgetCheck("run-1", "tenant-1", 0.6);
    const marks = await readRefusalMarks(at, [verdict.reason]);
    expect(errorReasonField(verdict.reason, marks, { paid: true })).toEqual({ errorReason: { code: "JOB_BUDGET_EXHAUSTED", params: { limit: "usd", mayHaveCost: 1 } } });
  });

  it("both runners hand the code of their last check to the event", () => {
    for (const file of ["runner.ts", "hierarchical-runner.ts"]) {
      expect(readFileSync(resolve(__dirname, "../pipeline", file), "utf8"), file).toMatch(/(?:failureSaid|endSaid) = afterWork\(refusalReason\(/);
    }
  });
});

describe("a stop after an earlier try", () => {
  it("is recorded for the step and said there and of the run, not of another step", async () => {
    await markThrown({ ...at, stepId: "s1" }, stopAfterSend());
    const marks = await readRefusalMarks(at, [STOPPED]);
    const cost = { code: "SCOPE_STOPPED", params: { scope: "company", mayHaveCost: 1 } };
    expect(withStepReasons({ id: "s1", error: STOPPED, costUsd: 0 }, marks)).toMatchObject({ errorReason: cost });
    expect(withStepReasons({ id: "s2", error: STOPPED, costUsd: 0 }, marks)).toMatchObject({ errorReason: { code: "SCOPE_STOPPED", params: { scope: "company" } } });
    expect(errorReasonField(`Step failed: ${STOPPED}`, marks)).toEqual({ errorReason: cost });
  });

  it("a stop before the first call writes no row and says nothing of money", async () => {
    expect(await markThrown(at, new ScopeStopError(STOPPED))).toBeNull();
    expect(db.create).not.toHaveBeenCalled();
  });

  it("a step that has cost something says so without a record", () => {
    expect(withStepReasons({ id: "s", error: STOPPED, costUsd: "0.02" })).toMatchObject({ errorReason: { params: { mayHaveCost: 1 } } });
  });
});

describe("a chain of models", () => {
  const model = (tier: "local" | "cheap" | "frontier", cost: number) => ({ id: tier, tier, costPer1kIn: cost, costPer1kOut: cost, capabilities: ["chat"] });
  const ask = (answers: Array<number | Error>) => runCascade({ taskType: "chat", requiredCapabilities: ["chat"] }, [model("local", 0), model("cheap", 1), model("frontier", 2)], async () => {
    const next = answers.shift()!;
    if (next instanceof Error) throw next;
    return { answer: "a", confidence: next, costUsd: 0.01 };
  }).then(() => null, (err: unknown) => err);

  it("a Stop at the second model says that the first may have cost money, and changes no field a decision reads", async () => {
    const err = await ask([0, new ScopeStopError(STOPPED)]) as ScopeStopError;
    expect(err.afterSend).toBe(false);
    expect(thrownReason(err)).toEqual({ code: "SCOPE_STOPPED", params: { scope: "company", mayHaveCost: 1 } });
    expect(thrownReason(await ask([new ScopeStopError(STOPPED)]))).toEqual({ code: "SCOPE_STOPPED", params: { scope: "company" } });
  });

  it("a later link that is refused before the send is not said alone, also after a reload", async () => {
    // The loop of the agent marks it only after it has gone on to another link.
    expect(readFileSync(resolve(__dirname, "../agent/claude.ts"), "utf8")).toMatch(/throw linkTried \? triedBefore\(err\) : err;[\s\S]*linkTried = true;\s*const switched = await switchToNextProvider/);
    const text = "Provider spend blocked: unbounded";
    const said = { code: refusalReason(text)!.code, params: { mayHaveCost: 1 } };
    expect(await markThrown({ ...at, stepId: "s1" }, triedBefore(new Error(text)))).toEqual(said);
    expect(errorReasonField(text, await readRefusalMarks(at, [text]))).toEqual({ errorReason: said });
  });
});

describe("two reasons under one text", () => {
  it("a team rule and rules that could not be read", async () => {
    expect(new TeamModelDenied(true).message).toBe(new TeamModelDenied().message);
    expect(await markThrown(at, new TeamModelDenied())).toBeNull();
    expect(db.create).not.toHaveBeenCalled();
    expect((await markThrown(at, new TeamModelDenied(true)))?.code).toBe("TEAM_RULES_UNREADABLE");
    const text = new TeamModelDenied().message;
    expect(errorReasonField(text, await readRefusalMarks(at, [text]))).toEqual({ errorReason: { code: "TEAM_RULES_UNREADABLE", params: {} } });
  });

  it("a connector that is gone and one whose cap is used up get the old text and tell the caller which it was", async () => {
    const seen: boolean[] = [];
    const ask = (install: unknown) => installRefusal({ tenantConnectorSpend: { update: async () => ({ spendUsd: 2 }) }, tenantConnector: { findFirst: async () => install } } as never,
      { tenantId: "tenant-1", installationId: "i", estimateMicros: 5, onGone: gone => { seen.push(gone); } });
    const text = await ask(null);
    expect(await ask({ spendCapUsd: null })).toBe(text);
    expect(await ask({ spendCapUsd: 1 })).toBe(text);
    expect(refusalReason(text)?.code).toBe("CONNECTOR_CAP_REACHED");
    expect(seen).toEqual([true, true, false]);
    await markRefusal({ ...at, stepId: "s1" }, text!, { code: CONNECTOR_CAP_GONE, params: {} });
    const marks = await readRefusalMarks(at, [text]);
    expect(withStepReasons({ id: "s1", toolCalls: [{ error: text }] }, marks).toolCalls).toEqual([{ error: text, errorReason: { code: CONNECTOR_CAP_GONE, params: {} } }]);
  });
});

describe("the record", () => {
  it("is read with the tenant, and only when a text needs it", async () => {
    expect(await readRefusalMarks(at, [null, "boom", "Monthly spend limit reached"])).toEqual([]);
    expect(db.findMany).not.toHaveBeenCalled();
    await markThrown({ ...at, tenantId: "tenant-2" }, stopAfterSend());
    expect(await readRefusalMarks(at, [STOPPED])).toEqual([]);
    expect(db.findMany.mock.calls[0]![0].where).toMatchObject({ tenantId: "tenant-1", resourceId: "run-1" });
  });

  it("never breaks the run or the page", async () => {
    db.create.mockRejectedValue(new Error("db"));
    db.findMany.mockRejectedValue(new Error("db"));
    await expect(markRefusal(at, STOPPED, { code: "X", params: {} })).resolves.toBeUndefined();
    await expect(readRefusalMarks(at, [STOPPED])).resolves.toEqual([]);
  });
});
