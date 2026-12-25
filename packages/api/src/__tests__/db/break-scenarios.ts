/**
 * The runs whose worker is broken (break-world.ts), in one list. `FIXED` names the moments the pipeline breaks them at every time: the first
 * and the last write of each, and every write at which the code before the repairs of GUV-03 went wrong. `pause` went wrong there without a
 * break as well, so it is also followed without one ("no break"); its named writes are those that a first, partial repair left wrong. The
 * whole sweep, every write of every run, is started by hand: see run-owner.md, "The proof".
 */
import { did, inOrder, type Mode, type Scenario, type Turn, type World } from "./break-world";

const twoSteps = [{ lane: "a", order: 0 }, { lane: "b", order: 1 }];
const onlyA = (brain: Scenario["brain"]): Scenario["brain"] => (t: Turn) => t.lane === "a" ? brain(t) : [];
const actsTwice = onlyA(inOrder(["probe_act", { what: "a_one" }], ["probe_act", { what: "a_two" }]));

/** Another provider takes the run over. Was the worker gone before it left its last turn, that is taken from the step after a while. */
const takeOver = async (w: World) => {
  const { db, call } = w.kit;
  if (!await db.handoffLedger.count({ where: { runId: w.runId, status: "OPEN" } })) return call("run", "/:id/resume", w.runId);
  await db.handoffLedger.updateMany({ where: { runId: w.runId, status: "OPEN" }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
  await call("run", "/:id/continue", w.runId, { provider: "OPENROUTER", model: "deepseek-chat" });
};
const handoff: Scenario = {
  name: "a handoff to another provider", lanes: 1, steps: twoSteps, brain: actsTwice,
  meanwhile: { onCall: 2, act: (w) => w.kit.call("run", "/:id/handoff", w.runId, { reason: "another one" }) },
  paused: takeOver,
};
const pause: Scenario = {
  name: "a pause, and two jobs for the same run after it", lanes: 1, steps: twoSteps, brain: actsTwice, twice: true,
  meanwhile: { onCall: 2, act: (w) => w.kit.call("run", "/:id/pause", w.runId) },
  paused: (w) => w.kit.call("run", "/:id/resume", w.runId),
};
const refusedAfterHandoff: Scenario = {
  ...handoff, name: "a handoff to a provider that refuses", refuses: (t) => t.provider === "OPENROUTER", ends: /refused|provider chain exhausted/,
};
const approval: Scenario = {
  name: "an action that waits for a yes", lanes: 1, steps: twoSteps, cards: 1, askedAgain: true,
  brain: onlyA(inOrder(["probe_act", { what: "a_one" }], ["probe_ask", { what: "a_asked" }], ["probe_act", { what: "a_two" }])),
};
const answer = "the blue one";
const question: Scenario = {
  name: "a question", lanes: 1, steps: twoSteps, cards: 1, note: answer, written: answer,
  brain: onlyA((t) => did(t.text, "a_one") && !t.text.includes(answer) ? [["ask_user", { question: "Which one?" }]]
    : inOrder(["probe_act", { what: "a_one" }], ["probe_act", { what: "a_two" }])(t) as never),
};
const steering: Scenario = {
  name: "a steering message", lanes: 1, steps: twoSteps, brain: actsTwice, written: answer,
  meanwhile: { onCall: 1, act: (w) => w.kit.call("run", "/:id/steer", w.runId, { content: answer }) },
};
const chat: Scenario = {
  name: "a chat message and its answer", lanes: 1, steps: twoSteps, brain: actsTwice, written: answer,
  meanwhile: { onCall: 1, act: (w) => w.kit.call("run", "/:id/chat", w.runId, { content: answer }) },
  check: async (w) => {
    const said = await w.kit.db.jobMessage.findMany({ where: { runId: w.runId, tenantId: w.kit.seed.tenantId, role: "ASSISTANT" } });
    return said.length === 1 ? [] : [`${said.length} answers in the chat`];
  },
};

const acting: Scenario = {
  name: "a step that acts twice, then a report", lanes: 1,
  steps: [{ lane: "a", order: 0 }, { lane: "b", order: 1 }],
  brain: (t) => t.lane === "a" ? inOrder(["probe_act", { what: "a_one" }], ["probe_act", { what: "a_two" }])(t) : [],
};
const parallel: Scenario = {
  name: "two steps side by side, then a report", lanes: 2,
  steps: [{ lane: "a", order: 0 }, { lane: "b", order: 0 }, { lane: "c", order: 1 }],
  brain: (t) => t.lane === "c" ? [] : inOrder(["probe_act", { what: `${t.lane}_one` }])(t),
};
const refusedBeside: Scenario = {
  ...parallel, name: "two steps side by side, one is refused after it acted", ends: /refused|provider chain exhausted/,
  refuses: (t) => t.lane === "a" && did(t.text, "a_one"),
};

const manager: Scenario = {
  name: "a manager with two delegates", lanes: 3, manager: "m",
  brain: (t) => t.lane !== "m" ? inOrder(["probe_act", { what: `${t.lane}_one` }])(t)
    : ["b", "c"].filter((lane) => !t.text.includes(`${lane} finished`)).map((lane) => ["delegate", { agentId: t.world.kit.agents[lane], task: `work of ${lane}` }]),
};

// Without EXACT_ACTION_APPROVAL a step does not stop at its card, so a yes and an answer have nothing to hold on to.
const ALL: Mode[] = ["plain", "exact", "owner"], CARDS: Mode[] = ["exact", "owner"];
export const SCENARIOS = {
  handoff: [handoff, ALL], refusedAfterHandoff: [refusedAfterHandoff, ALL], pause: [pause, ALL], approval: [approval, CARDS], question: [question, CARDS],
  steering: [steering, ALL], chat: [chat, ALL], acting: [acting, ALL], parallel: [parallel, ALL], refusedBeside: [refusedBeside, ALL], manager: [manager, ALL],
} satisfies Record<string, [Scenario, Mode[]]>;
export type Name = keyof typeof SCENARIOS;

export const FIXED: Record<Name, Partial<Record<Mode, string[]>>> = {
  handoff: {
    plain: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (5)"],
    exact: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (5)"],
    owner: ["lost: raw update runs (1)", "kept: RunStep.updateMany (9)", "kept: RunStep.updateMany (10)", "lost: RunStep.update (2)", "kept: raw update runs (15)"],
  },
  refusedAfterHandoff: {
    plain: ["lost: Run.updateMany (1)", "kept: HandoffLedger.update (2)", "lost: Run.update (2)", "kept: Run.update (2)", "lost: Run.updateMany (3)",
      "kept: ActivityLog.create (3)"],
    exact: ["lost: Run.updateMany (1)", "kept: HandoffLedger.update (2)", "lost: Run.update (2)", "kept: Run.update (2)", "lost: Run.updateMany, JobReceipt.create (1)",
      "kept: ActivityLog.create (3)"],
    owner: ["lost: raw update runs (1)", "kept: HandoffLedger.update (2)", "lost: Run.updateMany (7)", "kept: Run.updateMany (7)", "lost: Run.updateMany, JobReceipt.create (1)",
      "kept: raw update runs (13)"],
  },
  pause: {
    plain: ["no break", "lost: Run.updateMany (1)", "lost: ActivityLog.create (1)", "kept: ActivityLog.create (1)", "kept: Run.update (1)", "kept: RunStep.update (2)",
      "kept: ActivityLog.create (4)"],
    exact: ["no break", "lost: Run.updateMany (1)", "lost: UsageMeter.upsert (1)", "kept: ActivityLog.create (4)"],
    owner: ["no break", "lost: raw update runs (1)", "kept: raw update runs (15)"],
  },
  approval: {
    exact: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (8)"],
    owner: ["lost: raw update runs (1)", "kept: raw update runs (19)"],
  },
  question: {
    exact: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (7)"],
    owner: ["lost: raw update runs (1)", "kept: raw update runs (18)"],
  },
  steering: {
    plain: ["lost: Run.updateMany (1)", "kept: RunStep.updateMany, SteeringMessage.updateMany (1)", "lost: RunStep.updateMany (4)", "lost: RunStep.updateMany (5)",
      "kept: RunStep.updateMany (4)", "kept: RunStep.updateMany (5)", "lost: RunStep.update (1)", "kept: ActivityLog.create (4)"],
    exact: ["lost: Run.updateMany (1)", "kept: RunStep.updateMany, SteeringMessage.updateMany (1)", "lost: RunStep.updateMany (4)", "lost: RunStep.updateMany (5)",
      "kept: RunStep.updateMany (4)", "kept: RunStep.updateMany (5)", "lost: RunStep.update (1)", "kept: ActivityLog.create (4)"],
    owner: ["lost: raw update runs (1)", "kept: raw update runs (12)"],
  },
  chat: {
    plain: ["lost: Run.updateMany (1)", "kept: RunStep.updateMany, SteeringMessage.updateMany (1)", "lost: RunStep.updateMany (4)", "lost: RunStep.updateMany (5)",
      "kept: RunStep.updateMany (4)", "kept: RunStep.updateMany (5)", "lost: JobMessage.create, ActivityLog.create (1)", "kept: JobMessage.create, ActivityLog.create (1)",
      "lost: RunStep.update (1)", "kept: ActivityLog.create (4)"],
    exact: ["lost: Run.updateMany (1)", "kept: RunStep.updateMany, SteeringMessage.updateMany (1)", "lost: RunStep.updateMany (4)", "lost: RunStep.updateMany (5)",
      "kept: RunStep.updateMany (4)", "kept: RunStep.updateMany (5)", "lost: JobMessage.create, ActivityLog.create (1)", "kept: JobMessage.create, ActivityLog.create (1)",
      "lost: RunStep.update (1)", "kept: ActivityLog.create (4)"],
    owner: ["lost: raw update runs (1)", "kept: RunStep.updateMany, SteeringMessage.updateMany (1)", "lost: raw update runs (8)", "kept: raw update runs (8)",
      "lost: raw update runs (9)", "kept: raw update runs (9)", "lost: RunStep.updateMany (6)", "kept: RunStep.updateMany (6)",
      "lost: JobMessage.create, ActivityLog.create (1)", "kept: raw update runs (12)"],
  },
  acting: {
    plain: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (4)"],
    exact: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (4)"],
    owner: ["lost: raw update runs (1)", "kept: raw update runs (12)"],
  },
  parallel: {
    plain: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (5)"],
    exact: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (5)"],
    owner: ["lost: raw update runs (1)", "kept: raw update runs (14)"],
  },
  refusedBeside: {
    plain: ["lost: Run.updateMany (1)", "kept: RunStep.update (1)", "lost: RunStep.updateMany (6)", "lost: RunStep.updateMany (7)", "kept: RunStep.updateMany (6)",
      "kept: RunStep.updateMany (7)", "lost: RunStep.update (2)", "kept: RunStep.update (2)", "lost: ActivityLog.create (2)", "kept: ActivityLog.create (2)",
      "lost: UsageMeter.upsert (1)", "kept: UsageMeter.upsert (1)", "lost: ActivityLog.create (3)", "kept: ActivityLog.create (3)", "lost: Run.update (1)",
      "kept: Run.update (1)", "lost: Run.updateMany (2)", "kept: ActivityLog.create (4)"],
    exact: ["lost: Run.updateMany (1)", "kept: RunStep.update (1)", "lost: RunStep.updateMany (6)", "lost: RunStep.updateMany (7)", "kept: RunStep.updateMany (6)",
      "kept: RunStep.updateMany (7)", "lost: RunStep.update (2)", "kept: RunStep.update (2)", "lost: ActivityLog.create (2)", "kept: ActivityLog.create (2)",
      "lost: UsageMeter.upsert (1)", "kept: UsageMeter.upsert (1)", "lost: ActivityLog.create (3)", "kept: ActivityLog.create (3)", "lost: Run.update (1)",
      "kept: Run.update (1)", "lost: Run.updateMany, JobReceipt.create (1)", "kept: ActivityLog.create (4)"],
    owner: ["lost: raw update runs (1)", "kept: RunStep.update (1)", "lost: RunStep.updateMany (8)", "lost: RunStep.updateMany (9)", "kept: RunStep.updateMany (8)",
      "kept: RunStep.updateMany (9)", "lost: RunStep.update (2)", "kept: RunStep.update (2)", "lost: ActivityLog.create (2)", "kept: ActivityLog.create (2)",
      "lost: UsageMeter.upsert (1)", "kept: UsageMeter.upsert (1)", "lost: ActivityLog.create (3)", "kept: ActivityLog.create (3)", "lost: Run.updateMany (4)",
      "kept: Run.updateMany (4)", "lost: Run.updateMany, JobReceipt.create (1)", "kept: raw update runs (12)"],
  },
  manager: {
    plain: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (2)"],
    exact: ["lost: Run.updateMany (1)", "kept: ActivityLog.create (2)"],
    owner: ["lost: raw update runs (1)", "kept: raw update runs (21)"],
  },
};
