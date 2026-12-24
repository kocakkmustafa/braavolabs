import { afterEach, describe, expect, it, vi } from "vitest";
import { computerTaskInput, computerWork, onlyOnComputer, targetRunRefused } from "../computer-task";
import { computerTargetEnabled, computerTaskField, launchTarget, targetField } from "../computer-target";

// KOD-02: what a computer task is, and the switch. The routes and the database: computer-target.db.test.ts.
const SWITCHES = ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS", "COMPUTER_TARGET"];
const on = () => { for (const name of SWITCHES) vi.stubEnv(name, "true"); };
afterEach(() => vi.unstubAllEnvs());

const input = { kind: "computer.remote-exec", command: "ls" };
const step = (config: unknown, more = {}) => ({ name: "a", agentRole: "w", order: 0, config, ...more });
const task = { pipelineType: "SEQUENTIAL", steps: [step({ executionHost: "computer", input })], company: { status: "ACTIVE" } };
const workHash = computerWork(task)!.hash;
const id = "2b9a2c1e-1111-8222-8333-444455556666";
const code = (work: () => unknown) => { try { work(); } catch (err) { return (err as { code?: string }).code; } return "none"; };

describe("a computer task", () => {
  it("is one step for a computer with its own work", () => {
    expect(computerTaskInput(task)).toEqual(input);
    for (const pipeline of [null, undefined, {}, { ...task, steps: [] }, { ...task, steps: "x" }, { ...task, steps: [null] },
      { ...task, pipelineType: "HIERARCHICAL" }, { ...task, steps: [...task.steps, step({})] },
      { ...task, steps: [...task.steps, ...task.steps] }, { ...task, steps: [step({ executionHost: "server", input })] },
      ...[undefined, null, "ls", [input], {}, { kind: 1 }, { kind: "" }, { kind: "computer.effect" }, { kind: "computer.look" }]
        .map(bad => ({ ...task, steps: [step({ executionHost: "computer", input: bad })] }))]) {
      expect(computerTaskInput(pipeline as never)).toBeNull();
    }
  });
  it("refuses a run for a computer as soon as the server would have work, with every switch off", () => {
    expect(targetRunRefused({ targetComputerId: id, pipeline: task })).toBe(false);
    expect(targetRunRefused({ targetComputerId: id, pipeline: { ...task, steps: [step({})] } })).toBe(true);
    expect(targetRunRefused({ targetComputerId: id, pipeline: { ...task, pipelineType: "HIERARCHICAL" } })).toBe(true);
    for (const none of [null, undefined]) expect(targetRunRefused({ targetComputerId: none, pipeline: { steps: [step({})] } })).toBe(false);
  });
});

describe("the switch", () => {
  it("needs every other one", () => {
    on();
    expect(computerTargetEnabled()).toBe(true);
    for (const name of SWITCHES) {
      vi.stubEnv(name, "false");
      expect(computerTargetEnabled(), name).toBe(false);
      vi.stubEnv(name, "true");
    }
  });
  it("adds no field while it is off, and shows the computer to the run's owner only", () => {
    const actor = { tenantId: "t", userId: "u" };
    const run = { targetComputerId: id, ownerUserId: "u" };
    expect([computerTaskField(task), targetField(actor, run)]).toEqual([{}, {}]);
    on();
    expect(computerTaskField(task)).toEqual({ computerTask: true, computerWork: computerWork(task) });
    expect(computerTaskField({ steps: [] })).toEqual({ computerTask: false, computerWork: null });
    expect(targetField(actor, run)).toEqual({ targetComputerId: id });
    expect(targetField({ ...actor, userId: "v" }, run)).toEqual({});
    expect(targetField(actor, { ...run, targetComputerId: null })).toEqual({});
  });
});

it("a launch names one computer, sends no work of its own and needs a computer task of an active company", () => {
  expect(launchTarget({ targetComputerId: id, workHash }, task)).toEqual({ computerId: id, input, workHash });
  for (const bad of [undefined, {}, { targetComputerId: null }, { targetComputerId: id.toUpperCase() }, { targetComputerId: [id] }]) {
    expect(code(() => launchTarget(bad, task))).toBe("COMPUTER_REQUIRED");
  }
  expect(code(() => launchTarget({ targetComputerId: id, input: {} }, task))).toBe("COMPUTER_TASK_INPUT");
  expect(code(() => launchTarget({ targetComputerId: id }, { ...task, steps: [step({})] }))).toBe("COMPUTER_TASK_REQUIRED");
  expect(code(() => launchTarget({ targetComputerId: id }, { ...task, company: { status: "DRAFT" } }))).toBe("COMPANY_NOT_ACTIVE");
});

describe("the work the person reads", () => {
  const work = (value: unknown) => computerWork({ ...task, steps: [step({ executionHost: "computer", input: value })] })!;
  it("is whole, and shows what a screen would hide", () => {
    const hidden = { kind: "computer.remote-exec", command: "echo \u202etxt\u200b\n\u{e0041}", note: "Çalış" };
    const { text } = work(hidden);
    expect(text).toContain("echo \\u202etxt\\u200b\\n\\udb40\\udc41");
    expect(text).toContain("Çalış");
    expect(JSON.parse(text)).toEqual(hidden);
    expect(text).not.toMatch(/[\p{Cf}]/u);
  });
  it("writes a filler, a selector, a blank pattern and every space but the ordinary one as escapes", () => {
    for (const c of ["\u3164", "\u115f", "\u034f", "\ufe0f", "\u{e0100}", "\u2800", "\u00a0", "\u2003", "\u3000", "\u2028", "\ue000"]) {
      const value = { kind: "computer.remote-exec", command: `a${c}b c` };
      const { text } = work(value);
      expect(text).not.toContain(c);
      expect(text).toMatch(/a(\\u[0-9a-f]{4}){1,2}b c/);
      expect(JSON.parse(text)).toEqual(value);
    }
  });
  it("has another hash as soon as anything in it differs", () => {
    const hashes = [input, { ...input, command: "ls " }, { ...input, cwd: "/" }, { kind: "computer.remote-exec", command: "\u202e" },
      { kind: "computer.remote-exec", command: "\\u202e" }].map(value => work(value).hash);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    for (const bad of [undefined, null, "", hashes[1], [workHash], workHash.toUpperCase()]) {
      expect(code(() => launchTarget({ targetComputerId: id, workHash: bad }, task))).toBe("COMPUTER_TASK_CHANGED");
    }
  });
});

it("only the switch and a real computer task close the other ways to start it", async () => {
  expect(await onlyOnComputer(task)).toBe(false);
  on();
  expect(await onlyOnComputer(task)).toBe(true);
  expect(await onlyOnComputer({ ...task, steps: [step({ executionHost: "computer" })] })).toBe(false);
  vi.stubEnv("WORK_SESSIONS", "false");
  expect(await onlyOnComputer(task)).toBe(false);
});
