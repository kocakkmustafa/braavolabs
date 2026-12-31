import { describe, it, expect, vi } from "vitest";
import type express from "express";

vi.mock("../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { SpendBlocked } from "../../lib/provider-reservation";
import { PlatformSpendOff } from "./route-policy";
import { errorHandler, AppError } from "../../middleware/error";
import { scopes } from "./reservation";
import { SPEND_BLOCKED_PREFIX, loopRefusal, runSpendStop, spendStopScope, spendStopScopeOfError, spendStopScopeOfStepError } from "./spend-stop";

function handle(err: Error) {
  const res: any = { statusCode: 200, body: undefined, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  errorHandler(err, { path: "/x", method: "POST" } as express.Request, res, () => undefined);
  return res;
}

describe("MAL-04 p spend stop", () => {
  it("SpendBlocked message prefix and reason stay in sync with the parser", () => {
    const err = new SpendBlocked("company");
    expect(err.message).toBe(SPEND_BLOCKED_PREFIX + "company");
    expect(err.reason).toBe("company");
    expect(err).toBeInstanceOf(Error);
  });

  it.each(scopes)("limit scope %s is a spend stop", (scope) => {
    expect(spendStopScope(scope)).toBe(scope);
    expect(spendStopScopeOfError(new SpendBlocked(scope))).toBe(scope);
    expect(spendStopScopeOfStepError(new SpendBlocked(scope).message)).toBe(scope);
  });

  it("a used-up ceiling of the run is said in words and is no spend stop: raising a money limit would not help", () => {
    expect(loopRefusal("turns")).toBe("the run's limit of AI turns is reached. Start the job as a new run to go on.");
    expect(loopRefusal("agentMessages")).toBe("the run's limit of messages between agents is reached. Start the job as a new run to go on.");
    expect(loopRefusal("limitsChanged")).toBe("the limits of AI turns and messages were changed after this run had begun. Start the job as a new run to go on.");
    expect(loopRefusal("unknown")).toBe("loop unknown");
    expect(spendStopScopeOfStepError(new SpendBlocked(loopRefusal("turns")).message)).toBeNull();
  });

  it.each(["platform-off", "price-unknown", "unbounded", "stopped", "loop turn", "unavailable", "forbidden", "conflict", "duplicate", "incomplete", "Company", " company", "company "])(
    "reason %j is not a spend stop", (reason) => {
      expect(spendStopScope(reason)).toBeNull();
      expect(spendStopScopeOfError(new SpendBlocked(reason))).toBeNull();
      expect(spendStopScopeOfStepError(SPEND_BLOCKED_PREFIX + reason)).toBeNull();
    });

  it("a look-alike error is not a spend stop", () => {
    expect(spendStopScopeOfError(new Error("Provider spend blocked: company"))).toBeNull();
    expect(spendStopScopeOfError(Object.assign(new Error("x"), { reason: "company" }))).toBeNull();
    expect(spendStopScopeOfError({ message: "Provider spend blocked: company", reason: "company" })).toBeNull();
    expect(spendStopScopeOfError(new PlatformSpendOff())).toBeNull();
    expect(spendStopScopeOfError(null)).toBeNull();
    expect(spendStopScopeOfStepError(null)).toBeNull();
    expect(spendStopScopeOfStepError("Step failed: Provider spend blocked: company")).toBeNull();
  });

  it("error handler: reached limit -> 402 SPEND_STOPPED with the scope", () => {
    const res = handle(new SpendBlocked("agent"));
    expect(res.statusCode).toBe(402);
    expect(res.body).toEqual({ error: "Spend limit reached", code: "SPEND_STOPPED", details: { scope: "agent" }, errorReason: { code: "SPEND_STOPPED", params: { scope: "agent" } } });
  });

  it("error handler: another spend refusal is no spend stop; it has its own code (refusal-reason.test.ts)", () => {
    const res = handle(new SpendBlocked("platform-off"));
    expect(res.statusCode).toBe(422);
    expect(res.body.code).toBe("OWN_KEY_NEEDED");
    expect(handle(new AppError(409, "x", undefined, "BUDGET_CHANGED")).body.code).toBe("BUDGET_CHANGED");
  });

  describe("runSpendStop (run error decides, newest row per step agrees)", () => {
    const B = (scope: string) => SPEND_BLOCKED_PREFIX + scope;
    let seq = 0;
    const step = (stepIndex: number, status: string, error: string | null, at = ++seq) =>
      ({ id: `s${String(at).padStart(4, "0")}`, stepIndex, status, error, createdAt: new Date(1_000_000 + at * 1000) });
    const run = (error: string | null, steps: ReturnType<typeof step>[], status = "FAILED") => ({ status, error, steps });
    const stop = (scope: string, raiseCompanyId: string | null = null) => ({ code: "SPEND_STOPPED", scope, raiseCompanyId });

    it("sequential run: 'Step failed: ' + refusal and the failed step agree", () => {
      expect(runSpendStop(run("Step failed: " + B("company"), [step(0, "COMPLETED", null), step(1, "FAILED", B("company"))]), "co"))
        .toEqual(stop("company", "co"));
      expect(runSpendStop(run("Step failed: " + B("project"), [step(0, "FAILED", B("project"))]), "co")).toEqual(stop("project"));
    });

    it("not FAILED, no run error, or another run error -> null", () => {
      const failedStep = [step(0, "FAILED", B("company"))];
      expect(runSpendStop(run("Step failed: " + B("company"), failedStep, "RUNNING"), "co")).toBeNull();
      expect(runSpendStop(run(null, failedStep), "co")).toBeNull();
      expect(runSpendStop(run("Step failed: boom", failedStep), "co")).toBeNull();
      expect(runSpendStop(run("Step failed: " + B("platform-off"), [step(0, "FAILED", B("platform-off"))]), "co")).toBeNull();
    });

    it("run error names a refusal but no step row agrees -> null (fail closed)", () => {
      expect(runSpendStop(run("Step failed: " + B("company"), []), "co")).toBeNull();
      expect(runSpendStop(run("Step failed: " + B("company"), [step(0, "FAILED", B("tenant"))]), "co")).toBeNull();
    });

    it("retried run: an old refusal does not survive a retry that completed the step", () => {
      const steps = [step(0, "FAILED", B("company")), step(0, "COMPLETED", null), step(1, "FAILED", "boom")];
      expect(runSpendStop(run("Step failed: boom", steps), "co")).toBeNull();
    });

    it("retried run: an old refusal does not survive a retry that failed for another reason", () => {
      const steps = [step(0, "FAILED", B("company")), step(0, "FAILED", "boom")];
      expect(runSpendStop(run("Step failed: boom", steps), "co")).toBeNull();
    });

    it("retried run: an old refusal does not survive a retry whose failure wrote no failed step", () => {
      const steps = [step(0, "FAILED", B("company"))];
      expect(runSpendStop(run("Run timed out after 600s (limit: 600s).", steps), "co")).toBeNull();
      expect(runSpendStop(run("Run crashed and the retry allowance is exhausted (retries_exhausted).", steps), "co")).toBeNull();
    });

    it("retried run: a new refusal after an older other failure is found (newest row, any array order)", () => {
      const older = step(0, "FAILED", "boom");
      const newer = step(0, "FAILED", B("company"));
      expect(runSpendStop(run("Step failed: " + B("company"), [newer, older]), "co")).toEqual(stop("company", "co"));
      expect(runSpendStop(run("Step failed: " + B("company"), [older, newer]), "co")).toEqual(stop("company", "co"));
    });

    it("retried run: the old refusal row alone does not corroborate a new refusal of the same scope that wrote no row", () => {
      const steps = [step(0, "FAILED", B("company")), step(0, "COMPLETED", null)];
      expect(runSpendStop(run("Step failed: " + B("company"), steps), "co")).toBeNull();
    });

    it("hierarchical run: the manager failure (bare run error, stepIndex 0) decides, not a failed worker", () => {
      const manager = step(0, "FAILED", B("company"));
      const worker = step(3, "FAILED", "worker boom");
      expect(runSpendStop(run(B("company"), [manager, worker]), "co")).toEqual(stop("company", "co"));
      // Manager ended the run for another reason; a worker that hit a limit does not offer a raise.
      const manager2 = step(0, "FAILED", "manager boom");
      const worker2 = step(2, "FAILED", B("agent"));
      expect(runSpendStop(run("manager boom", [manager2, worker2]), "co")).toBeNull();
    });

    it("mixed parallel group: any other failure means a raise alone does not fix the run -> null, in any position", () => {
      const refused = step(1, "FAILED", B("company"));
      const other = step(2, "FAILED", "boom");
      for (const steps of [[other, refused], [refused, other]]) {
        expect(runSpendStop(run("Step failed: " + B("company"), steps), "co")).toBeNull();
        expect(runSpendStop(run("Step failed: boom", steps), "co")).toBeNull();
      }
    });

    it("parallel member that threw and left its row RUNNING -> null", () => {
      const steps = [step(1, "FAILED", B("company")), step(2, "RUNNING", null)];
      expect(runSpendStop(run("Step failed: " + B("company"), steps), "co")).toBeNull();
    });

    it("older failed-then-completed step does not block a real refusal in a later step", () => {
      const steps = [step(0, "FAILED", "boom"), step(0, "COMPLETED", null), step(1, "FAILED", B("company"))];
      expect(runSpendStop(run("Step failed: " + B("company"), steps), "co")).toEqual(stop("company", "co"));
    });

    it("parallel group where every failed member hit the same limit -> SPEND_STOPPED", () => {
      const steps = [step(0, "COMPLETED", null), step(1, "FAILED", B("company")), step(2, "FAILED", B("company"))];
      expect(runSpendStop(run("Step failed: " + B("company"), steps), "co")).toEqual(stop("company", "co"));
      // Two different limits: raising the company limit alone is not enough.
      const mixed = [step(1, "FAILED", B("company")), step(2, "FAILED", B("project"))];
      expect(runSpendStop(run("Step failed: " + B("company"), mixed), "co")).toBeNull();
    });

    it("hierarchical retry with a stale run error: the new manager row decides, old worker refusals do not", () => {
      // Attempt 1: worker (stepIndex 3) and manager refused by the company limit. Attempt 2: new manager row ends on a
      // handoff refusal that does not rewrite run.error.
      const steps = [step(0, "FAILED", B("company")), step(3, "FAILED", B("company")), step(0, "FAILED", "Handoff refused")];
      expect(runSpendStop(run(B("company"), steps), "co")).toBeNull();
    });

    it("hierarchical run: a bare run error needs the manager row, not a worker, to agree", () => {
      const worker = step(2, "FAILED", B("company"));
      const manager = step(0, "FAILED", "manager boom");
      expect(runSpendStop(run(B("company"), [manager, worker]), "co")).toBeNull();
      expect(runSpendStop(run(B("company"), [worker]), "co")).toBeNull();
    });

    describe("the limit to raise is named for the three limits with a setter, each its own", () => {
      const by = (agentId: string | null, row: ReturnType<typeof step>) => ({ ...row, agentId });
      const refusedBy = (scope: string, ...agents: (string | null)[]) => runSpendStop(
        run("Step failed: " + B(scope), agents.map((a, i) => by(a, step(i, "FAILED", B(scope))))), "co", "pipe");

      it("company, project and agent answer their own id only", () => {
        expect(refusedBy("company", "ag-1")).toEqual(stop("company", "co"));
        expect(refusedBy("project", "ag-1")).toEqual({ ...stop("project"), raiseProjectId: "pipe" });
        expect(refusedBy("agent", "ag-1")).toEqual({ ...stop("agent"), raiseAgentId: "ag-1" });
      });

      it.each(["tenant", "run", "job"])("a refusal by the %s limit offers nothing", (scope) => {
        expect(refusedBy(scope, "ag-1")).toEqual(stop(scope));
      });

      it("agent limit: one agent in two steps is named; two agents, or a step whose agent is gone, are not", () => {
        expect(refusedBy("agent", "ag-1", "ag-1")).toEqual({ ...stop("agent"), raiseAgentId: "ag-1" });
        expect(refusedBy("agent", "ag-1", "ag-2")).toEqual(stop("agent"));
        expect(refusedBy("agent", "ag-1", null)).toEqual(stop("agent"));
        expect(refusedBy("agent", null)).toEqual(stop("agent"));
      });

      it("agent limit: neither a finished step nor an older attempt lends its agent", () => {
        const steps = [by("ag-9", step(0, "COMPLETED", null)), by("ag-8", step(1, "FAILED", "boom")), by("ag-1", step(1, "FAILED", B("agent")))];
        expect(runSpendStop(run("Step failed: " + B("agent"), steps), "co", "pipe")).toEqual({ ...stop("agent"), raiseAgentId: "ag-1" });
      });

      it("hierarchical run: the manager is the agent, not a refused worker", () => {
        const steps = [by("boss", step(0, "FAILED", B("agent"))), by("worker", step(2, "FAILED", B("agent")))];
        expect(runSpendStop(run(B("agent"), steps), "co", "pipe")).toEqual({ ...stop("agent"), raiseAgentId: "boss" });
      });
    });
  });
});
