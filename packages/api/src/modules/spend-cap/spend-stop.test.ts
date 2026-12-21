import { describe, it, expect, vi } from "vitest";
import type express from "express";

vi.mock("../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { SpendBlocked } from "../../lib/provider-reservation";
import { PlatformSpendOff } from "./route-policy";
import { errorHandler, AppError } from "../../middleware/error";
import { scopes } from "./reservation";
import { SPEND_BLOCKED_PREFIX, runSpendStop, spendStopScope, spendStopScopeOfError, spendStopScopeOfStepError } from "./spend-stop";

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
    expect(res.body).toEqual({ error: "Spend limit reached", code: "SPEND_STOPPED", details: { scope: "agent" } });
  });

  it("error handler: other spend refusals keep their old handling (500, no code)", () => {
    const res = handle(new SpendBlocked("platform-off"));
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBeUndefined();
    expect(handle(new AppError(409, "x", undefined, "BUDGET_CHANGED")).body.code).toBe("BUDGET_CHANGED");
  });

  it("runSpendStop: only a FAILED run whose last failed step hit a limit", () => {
    const step = (stepIndex: number, status: string, error: string | null) => ({ stepIndex, status, error });
    expect(runSpendStop({ status: "FAILED", steps: [step(0, "FAILED", "Provider spend blocked: company")] }, "co"))
      .toEqual({ code: "SPEND_STOPPED", scope: "company", raiseCompanyId: "co" });
    expect(runSpendStop({ status: "RUNNING", steps: [step(0, "FAILED", "Provider spend blocked: company")] }, "co")).toBeNull();
    expect(runSpendStop({ status: "FAILED", steps: [] }, "co")).toBeNull();
    // Ordered by stepIndex, not by array position.
    expect(runSpendStop({ status: "FAILED", steps: [step(3, "FAILED", "boom"), step(1, "FAILED", "Provider spend blocked: tenant")] }, "co")).toBeNull();
    expect(runSpendStop({ status: "FAILED", steps: [step(3, "FAILED", "Provider spend blocked: tenant"), step(1, "FAILED", "boom")] }, "co"))
      .toEqual({ code: "SPEND_STOPPED", scope: "tenant", raiseCompanyId: null });
  });
});
