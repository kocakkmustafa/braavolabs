import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { AppError, errorHandler } from "../../middleware/error";
import { ScopeStopError } from "../pipeline/scope-stop-guard";
import { errorReasonField, noteReasonField, thrownReason, refusalReason, withRiskReason, withStepReasons } from "./refusal-reason";
import { scopes } from "./reservation";
import { loopRefusal, SPEND_BLOCKED_PREFIX } from "./spend-stop";

const SRC = resolve(__dirname, "../..");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
const files = (dir = SRC): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? files(join(dir, entry.name)) : /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [relative(SRC, join(dir, entry.name))] : []);
const all = files().filter(file => file !== "modules/spend-cap/refusal-reason.ts").map(file => ({ file, source: read(file) }));
const code = (text: string) => refusalReason(text)?.code ?? null;
const blocked = (reason: string) => SPEND_BLOCKED_PREFIX + reason;

/** Every string literal of a source, comment lines left out, each `${...}` filled with a number (a name is a string to every rule that takes one). */
function literals(source: string): string[] {
  const bare = source.replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "").replace(/([`"]) \+\s*\1/g, ""); // a text written in two halves
  return [...bare.matchAll(/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)]
    .map(m => (m[1] ?? m[2]!).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "7").replace(/\\"/g, '"'));
}
const between = (source: string, from: string, to: string) => {
  const start = source.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return source.slice(start, end);
};
const everyLiteral = all.flatMap(({ source }) => literals(source));

describe("every refusal text has a code, read from the sources", () => {
  const unmapped = (texts: readonly string[]) => [...new Set(texts.filter(text => !refusalReason(text)))];

  it("a spend refusal, wherever it is thrown", () => {
    const thrown = all.flatMap(({ source }) => [...source.matchAll(/new SpendBlocked\(\s*(?:[\w.]+ === "[\w-]+" \? )?"([^"]+)"(?: : "([^"]+)")?/g)]
      .flatMap(m => m[2] ? [m[1]!, m[2]] : [m[1]!]));
    expect(new Set(thrown).size).toBeGreaterThanOrEqual(18);
    expect(unmapped(thrown.map(blocked))).toEqual([]);
    // Written out in full, for example as an AppError.
    const whole = everyLiteral.filter(text => text.startsWith(SPEND_BLOCKED_PREFIX) && text !== SPEND_BLOCKED_PREFIX && text !== blocked("7"));
    expect(whole.length).toBeGreaterThan(0);
    expect(unmapped(whole)).toEqual([]);
  });

  it("a reason that is answered as a value and thrown by its caller", () => {
    const reservation = [...between(read("modules/spend-cap/reservation.ts"), '| { decision: "deny"', "};").matchAll(/"([a-z-]+)"/g)]
      .map(m => m[1]!).filter(r => !["deny", "unknown"].includes(r));
    expect(reservation).toEqual(expect.arrayContaining(["forbidden", "duplicate", "conflict", "unbounded", "incomplete", "unavailable"]));
    const session = [...read("lib/session-call-hold.ts").matchAll(/return (?:noBudget\(limits\) \? null : )?"([a-z-]+)";/g)].map(m => m[1]!);
    expect(session.length).toBeGreaterThanOrEqual(7);
    const limits = [...between(read("lib/session-hold-store.ts"), "async function limitsOf", "export const noBudget").matchAll(/(?:return|:) "([a-z-]+)";/g)].map(m => m[1]!);
    expect(limits.length).toBeGreaterThanOrEqual(3);
    const elsewhere = [["modules/spend-cap/route-policy.ts", "platform-key paid calls are off"], ["services/ai-client.ts", "unbounded transport"], ["lib/member-key-scope.ts", "member-key-only"],
      ["lib/provider-reservation.ts", "the run waits"], ["lib/provider-reservation.ts", "provider mismatch"], ["lib/provider-reservation.ts", "model mismatch"]] as const;
    for (const [file, text] of elsewhere) expect(read(file), file).toContain(text);
    expect(unmapped([...reservation, ...scopes, ...session, ...limits, ...elsewhere.map(([, text]) => text), "cancelled", "unknown"].map(blocked))).toEqual([]);
  });

  it("a used-up ceiling and a run limit that is too small", () => {
    expect(unmapped(["turns", "agentMessages", "duplicate", "conflict", "forbidden", "unknown", "limitsChanged"].map(r => blocked(loopRefusal(r))))).toEqual([]);
    const small = literals(read("lib/provider-reservation.ts")).filter(text => text.includes("is too small"));
    expect(small).toHaveLength(1);
    expect(refusalReason(blocked(small[0]!))).toEqual({ code: "RUN_LIMIT_TOO_SMALL", params: { limitUsd: 7, callUsd: 7, leftUsd: 7, neededUsd: 7 } });
  });

  it("a stop of the run by its governance, and the global Stop", () => {
    // Said by a person or a rule in its own words, or no refusal of a customer's work.
    const free = [/^Run not found$/, /^Content flagged for brand safety/, /unanswered outreach messages to/, /^Run was manually stopped by governance policy$/];
    const engine = [...read("modules/governance/engine.ts").matchAll(/reason: ([^\n]*)/g)].flatMap(m => literals(m[1]!)).filter(text => /^(?:[A-Z][a-z]|7)/.test(text) && !free.some(rule => rule.test(text)));
    expect(engine.length).toBeGreaterThanOrEqual(7);
    const stop = literals(read("modules/governance/scope-stop.ts")).filter(text => /^(?:Global stop|Agent "|This work was stopped|Stop state)/.test(text));
    expect(stop.length).toBeGreaterThanOrEqual(4);
    const job = literals(read("modules/run/job-budget.ts")).filter(text => /^Job scope/.test(text));
    const retry = literals(read("modules/run/retry.ts")).filter(text => /^Job budget/.test(text));
    expect(job).toHaveLength(2);
    expect(retry.length).toBeGreaterThan(0);
    // The reason with its list of what is used up is one template over several lines.
    expect(read("modules/run/job-budget.ts")).toContain("`Job budget exhausted (${dimensions");
    expect(unmapped([...engine, ...stop.map(text => text.replace("(7)", "(company)")), ...job, ...retry, "Job budget exhausted (usd: 2 of 1; steps: 4 of 3)"])).toEqual([]);
  });

  it("an end that the run itself wrote", () => {
    const own = everyLiteral.filter(text => /^(?:Run budget exhausted|Run timed out after|Run crashed and|Run failed for|The run was stopped\.$|The run changed while this step|The spending limit of this step is)/.test(text));
    expect(new Set(own).size).toBeGreaterThanOrEqual(11);
    expect(unmapped(own)).toEqual([]);
    expect(read("services/team-model-policy.ts")).toContain("Team model policy denied dispatch");
    expect(read("modules/run/router.ts")).toContain("; step rerun refused (scope_stop_engaged)");
  });

  it("a paid tool call that was refused before it ran", () => {
    const refused = everyLiteral.filter(text =>
      /(?:; the (?:action|paid call) was not (?:run|started)(?: and its approval is unspent)?|a paid call is not run without one|paid calls\/min for "7"|per-tenant spend cap \(\$7\)\. Raise.*|without a spend cap\. Set a cap.*|does not run on this path .*|cannot run outside a governed pipeline run|; "7" was not started)$/.test(text));
    expect(new Set(refused).size).toBeGreaterThanOrEqual(34);
    const spoken = refused.map(text => text.replace("limit of the 7", "limit of the project"));
    expect(unmapped(spoken)).toEqual([]);
    expect(new Set(spoken.map(code))).toEqual(new Set(["ACTION_NOT_RUN", "ACTION_OVER_BUDGET", "CONNECTOR_CAP_GONE", "CONNECTOR_CAP_REACHED", "CONNECTOR_NOT_FREE", "MONTH_LIMIT_REACHED", "SPEND_BUDGET_UNREADABLE", "SPEND_HALTED"]));
  });

  it("a phone call that was refused before the dialling", () => {
    const thrown = [...read("modules/voice/voice.service.ts").matchAll(/new AppError\(\s*\d+,\s*("[^"]+"|`[^`]+`)/g)].flatMap(m => literals(m[1]!))
      .filter(text => !/E\.164|not found|Unknown voice provider/.test(text));
    expect(thrown.length).toBeGreaterThanOrEqual(3);
    expect(unmapped(thrown)).toEqual([]);
    expect(everyLiteral).toContain("Conflicting media authority");
    expect(code("Conflicting media authority")).toBe("MEDIA_AUTHORITY_CONFLICT");
  });
});

describe("what a code says about money", () => {
  it("never calls a call unsent when it may have been paid", () => {
    for (const reason of ["pending receipt", "overrun", "provider mismatch", "model mismatch", "unavailable", "duplicate", "conflict", "cancelled", "unknown", "invalid context", "forbidden", "unverified checkpoint", "unverified turn", "loop duplicate", "loop conflict"]) {
      expect(code(blocked(reason)), reason).toBe("SPEND_OUTCOME_UNKNOWN");
    }
    expect(code("Paid action already requested. Check the external result before retrying.")).toBe("SPEND_OUTCOME_UNKNOWN");
  });

  it("says of an approved action, and of a loop that had acted, that something ran before", () => {
    expect(refusalReason("Run budget exhausted after paid replay")).toEqual({ code: "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", params: {} });
    expect(code("Run budget exhausted before paid replay")).toBe("RUN_BUDGET_EXHAUSTED");
    const suffix = literals(read("modules/agent/claude.ts")).find(text => text.startsWith("What was already done stays done"))!;
    expect(refusalReason(`Global stop is engaged (company). ${suffix}`)).toEqual({ code: "STOPPED_AFTER_WORK", params: { scope: "company" } });
    expect(refusalReason(`Stop state could not be read. ${suffix}`)).toEqual({ code: "STOPPED_AFTER_WORK", params: {} });
    expect(refusalReason(`Something else. ${suffix}`)).toBeNull();
  });

  it("a stop after an earlier try carries that as a number, the only kind of value besides a text that every client keeps", () => {
    expect(thrownReason(Object.assign(new ScopeStopError("Global stop is engaged (company)"), { afterSend: true }))).toEqual({ code: "SCOPE_STOPPED", params: { scope: "company", mayHaveCost: 1 } });
    expect(thrownReason(new ScopeStopError("Global stop is engaged (company)"))).toEqual({ code: "SCOPE_STOPPED", params: { scope: "company" } });
  });

  it("knows only the whole text: a longer or a quoted one is not ours", () => {
    for (const text of [SPEND_BLOCKED_PREFIX, blocked("company "), blocked("toString"), blocked("later"), "The model said: Provider spend blocked: company",
      "Monthly spend limit reached.", "Monthly spend limit reached\nand more", "Hard stop: Global stop is engaged", "HTTP 402: the action was not run", "", null, undefined, 5, {}, "x".repeat(20_000)]) {
      expect(refusalReason(text)).toBeNull();
    }
  });

  it("gives the values a sentence needs and nothing else", () => {
    expect(refusalReason("Step failed: Provider spend blocked: project")).toEqual({ code: "SPEND_STOPPED", params: { scope: "project" } });
    expect(refusalReason(blocked("the run's limit of 0.5 USD is too small. This call can cost up to 0.734 USD and 0.31 USD is left for it. Set the limit to at least 0.93 USD.")))
      .toEqual({ code: "RUN_LIMIT_TOO_SMALL", params: { limitUsd: 0.5, callUsd: 0.734, leftUsd: 0.31, neededUsd: 0.93 } });
    expect(refusalReason("Run cost $0.9123 exceeds 90% of budget ($1.00)")).toEqual({ code: "RUN_COST_SHARE", params: { costUsd: 0.9123, percent: 90, budgetUsd: 1 } });
    expect(refusalReason("5 consecutive step failures detected")).toEqual({ code: "STEP_FAILURES", params: { count: 5 } });
    expect(refusalReason('Stopped before its next call: Agent "Ada" is locked')).toEqual({ code: "AGENT_LOCKED", params: { agent: "Ada" } });
    expect(refusalReason("Global stop is engaged (tenant); step rerun refused (scope_stop_engaged)")).toEqual({ code: "SCOPE_STOPPED", params: { scope: "tenant" } });
    expect(refusalReason("Run timed out after 1801s (limit: 1800s).")).toEqual({ code: "RUN_TIMED_OUT", params: { seconds: 1801, limitSeconds: 1800 } });
    expect(refusalReason('Tool "send_email": the monthly spend limit of the account does not cover it; the action was not run')).toEqual({ code: "MONTH_LIMIT_REACHED", params: { scope: "tenant" } });
    for (const [list, params] of [["usd: 2 of 1", { limit: "usd" }], ["steps: 4 of 3; usd: 2 of 1", { limit: "usd" }], ["time: 9 of 8", { limit: "time" }], ["time: 9 of 8; steps: 4 of 3", {}]] as const) {
      expect(refusalReason(`Job budget exhausted (${list})`)).toEqual({ code: "JOB_BUDGET_EXHAUSTED", params });
    }
    expect(refusalReason("All 3 candidate provider(s) failed in multi-model compare: openai/x (no)")).toEqual({ code: "COMPARE_ALL_FAILED", params: { count: 3 } });
  });
});

describe("the field beside the old text", () => {
  it("is absent without a text and null for a text that is not ours", () => {
    expect(errorReasonField(null)).toEqual({});
    expect(errorReasonField("boom")).toEqual({ errorReason: null });
  });

  it("a step: its error, its note and its tool calls, every old field as it was", () => {
    const error = blocked("agent");
    const row = { id: "s", reasoning: `Step failed: ${error} The step went on without a tool.`, error, toolCalls: [{ id: "t", error: null }, { id: "u", error: "no" }] };
    const said = withStepReasons(row);
    expect(said).toMatchObject(row);
    expect(said).toMatchObject({ errorReason: { code: "SPEND_STOPPED" }, noteReason: { code: "SPEND_STOPPED", params: { scope: "agent" } } });
    expect(said.toolCalls).toEqual([{ id: "t", error: null }, { id: "u", error: "no", errorReason: null }]);
    for (const own of ["I read the report.", "Step failed: the page was empty, so I used the other one."]) expect(noteReasonField({ reasoning: own, error: null })).toEqual({});
    expect(noteReasonField({ reasoning: "Stopped before its next call: Stop state could not be read", error: null })).toEqual({ noteReason: { code: "STOP_UNREADABLE", params: {} } });
  });

  it("an activity row", () => {
    const row = { id: "a", details: { reason: "Monthly spend limit reached" } };
    expect(withRiskReason(row)).toEqual({ ...row, errorReason: { code: "MONTH_LIMIT_REACHED", params: {} } });
    for (const details of [null, "x", [], {}]) expect(withRiskReason({ details })).toEqual({ details });
  });
});

describe("the error handler", () => {
  const answer = (err: Error) => {
    const res: any = { status(s: number) { res.statusCode = s; return res; }, json(b: unknown) { res.body = b; return res; } };
    errorHandler(err, { path: "/x", method: "POST", id: "r", headers: {} } as any, res, (() => undefined) as any);
    return { status: res.statusCode, body: res.body };
  };

  it("a spend refusal before the call is a 422 with a code; one that may have been paid stays a 500", () => {
    const price = { code: "SPEND_PRICE_UNKNOWN", params: {} };
    expect(answer(new Error(blocked("price-unknown")))).toEqual({ status: 422, body: { error: blocked("price-unknown"), code: price.code, errorReason: price } });
    const open = { code: "SPEND_OUTCOME_UNKNOWN", params: {} };
    for (const reason of ["overrun", "unavailable", "pending receipt"]) {
      expect(answer(new Error(blocked(reason)))).toEqual({ status: 500, body: { error: "Internal server error", requestId: "r", code: open.code, errorReason: open } });
    }
    for (const other of [blocked("something new"), "Monthly spend limit reached"]) expect(answer(new Error(other))).toEqual({ status: 500, body: { error: "Internal server error", requestId: "r" } });
  });

  it("an AppError keeps its status, text, details and code", () => {
    expect(answer(new AppError(409, "Voice agent is disabled"))).toEqual({ status: 409, body: { error: "Voice agent is disabled", details: undefined, code: "VOICE_AGENT_INACTIVE", errorReason: { code: "VOICE_AGENT_INACTIVE", params: {} } } });
    expect(answer(new AppError(400, "Invalid budget: x", { a: 1 }, "OLD")).body).toMatchObject({ details: { a: 1 }, code: "OLD", errorReason: { code: "BUDGET_INVALID" } });
    expect(answer(new AppError(404, "Run not found")).body).toEqual({ error: "Run not found", details: undefined });
  });

  it("a run that is not started for a limit says whose limit it is", () => {
    const reached = answer(new AppError(402, "Spend limit reached", { scope: "project" }, "SPEND_STOPPED"));
    expect(reached).toEqual({ status: 402, body: { error: "Spend limit reached", details: { scope: "project" }, code: "SPEND_STOPPED", errorReason: { code: "SPEND_STOPPED", params: { scope: "project" } } } });
    expect(answer(new AppError(402, "Spend limit reached", { scope: "x" }, "SPEND_STOPPED")).body).not.toHaveProperty("errorReason.code");
  });

  it("a run that is not started because paid calls were stopped says that, not that a limit was reached", () => {
    const { status, body } = answer(new AppError(402, "Spend limit reached", { scope: "tenant", halted: true }, "SPEND_STOPPED"));
    expect(status).toBe(402);
    expect(body).toMatchObject({ error: "Spend limit reached", code: "SPEND_STOPPED", errorReason: { code: "SPEND_HALTED", params: {} } });
    expect(read("modules/spend-cap/run-budget.ts")).toContain('if (fence.halted) throw exhausted("tenant", true);');
  });

  it("a global Stop keeps its answer", () => {
    const stop = { code: "SCOPE_STOPPED", params: { scope: "company" } };
    expect(answer(new ScopeStopError("Global stop is engaged (company)"))).toEqual({ status: 409, body: { error: "Global stop is engaged (company)", code: stop.code, errorReason: stop } });
  });
});
