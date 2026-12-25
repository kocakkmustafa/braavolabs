/** The worker is broken at every write of runs a person takes part in: a handoff, an approval, a question, a steering message, a chat. See break-world.ts. */
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { breakEverywhere, did, inOrder, openKit, setMode, type Mode, type Scenario, type Turn, type World } from "./break-world";
import { hasTestDb } from "./db-harness";

const steps = [{ lane: "a", order: 0 }, { lane: "b", order: 1 }];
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
  name: "a handoff to another provider", lanes: 1, steps, brain: actsTwice,
  meanwhile: { onCall: 2, act: (w) => w.kit.call("run", "/:id/handoff", w.runId, { reason: "another one" }) },
  paused: takeOver,
};
const pause: Scenario = {
  name: "a pause, and two jobs for the same run after it", lanes: 1, steps, brain: actsTwice, twice: true,
  meanwhile: { onCall: 2, act: (w) => w.kit.call("run", "/:id/pause", w.runId) },
  paused: (w) => w.kit.call("run", "/:id/resume", w.runId),
};
const refusedAfterHandoff: Scenario = {
  ...handoff, name: "a handoff to a provider that refuses", refuses: (t) => t.provider === "OPENROUTER", ends: /refused|provider chain exhausted/,
};
const approval: Scenario = {
  name: "an action that waits for a yes", lanes: 1, steps, cards: 1, askedAgain: true,
  brain: onlyA(inOrder(["probe_act", { what: "a_one" }], ["probe_ask", { what: "a_asked" }], ["probe_act", { what: "a_two" }])),
};
const answer = "the blue one";
const question: Scenario = {
  name: "a question", lanes: 1, steps, cards: 1, note: answer, written: answer,
  brain: onlyA((t) => did(t.text, "a_one") && !t.text.includes(answer) ? [["ask_user", { question: "Which one?" }]]
    : inOrder(["probe_act", { what: "a_one" }], ["probe_act", { what: "a_two" }])(t) as never),
};
const steering: Scenario = {
  name: "a steering message", lanes: 1, steps, brain: actsTwice, written: answer,
  meanwhile: { onCall: 1, act: (w) => w.kit.call("run", "/:id/steer", w.runId, { content: answer }) },
};
const chat: Scenario = {
  name: "a chat message and its answer", lanes: 1, steps, brain: actsTwice, written: answer,
  meanwhile: { onCall: 1, act: (w) => w.kit.call("run", "/:id/chat", w.runId, { content: answer }) },
  check: async (w) => {
    const said = await w.kit.db.jobMessage.findMany({ where: { runId: w.runId, tenantId: w.kit.seed.tenantId, role: "ASSISTANT" } });
    return said.length === 1 ? [] : [`${said.length} answers in the chat`];
  },
};

describe.skipIf(!hasTestDb)("a worker that is gone at any write: people (real PostgreSQL)", () => {
  let kit: Awaited<ReturnType<typeof openKit>>;
  beforeAll(async () => { kit = await openKit("breakpeople"); }, 120_000);
  afterAll(async () => { await kit?.close(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  describe.each<Mode>(["plain", "exact", "owner"])("switches: %s", (mode) => {
    // Without EXACT_ACTION_APPROVAL a step does not stop at its card, so a yes and an answer have nothing to hold on to.
    it.each([handoff, refusedAfterHandoff, pause, ...(mode === "plain" ? [] : [approval, question]), steering, chat])("$name", async (scenario) => {
      setMode(mode);
      await breakEverywhere(kit, scenario);
    }, 600_000);
  });
});
