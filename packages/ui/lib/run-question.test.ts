import { afterEach, describe, expect, it, vi } from "vitest";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";

// The question of an agent on the run page: the real page over a small renderer, the network is replaced.
const words = messagesOf("en").app;
const question = (id: string, more: object = {}) => ({ id, type: "INPUT", status: "PENDING", description: `Question ${id}`, ...more });
afterEach(() => vi.unstubAllGlobals());

async function open(...approvals: object[]) {
  const run: any = {
    id: "run-1", status: "COMPLETED" /* no live updates */, costUsd: 0, createdAt: "2026-12-23T12:00:00.000Z", steps: [], approvals,
    pipeline: { id: PIPELINE, name: "Weekly", company: { id: "co-1", name: "Acme" } },
  };
  const net = { refuse: false, hold: null as Promise<void> | null };
  const h = mountScreen("app/companies/[id]/runs/[runId]/page.tsx", {
    params: { id: "co-1", runId: "run-1" },
    get: async (call: { method?: string; path: string; body?: any }) => {
      if (call.method !== "POST") return run;
      await net.hold;
      if (net.refuse) throw new TypeError("Failed to fetch");
      return { success: true, decision: call.body.decision };
    },
  } as never);
  await h.mount();
  const field = () => h.all((n) => n.type === "input" && n.props.placeholder === words.runDetail.answerPlaceholder)[0]!;
  const type = async (value: string) => { field().el.value = value; await h.fire(field(), "onChange", { target: { value } }); };
  const enter = (native = {}, keyCode = 13) => h.fire(field(), "onKeyDown", { key: "Enter", shiftKey: false, keyCode, nativeEvent: native });
  const sent = () => h.calls.filter((c: any) => c.method === "POST").map((c: any) => [c.path.split("/")[2], c.body.decision, c.body.note]);
  return Object.assign(h, { run, net, field, type, enter, sent });
}

describe("the question of an agent on the run page", () => {
  it("can be rejected without an answer, and the typed text is not sent with it", async () => {
    const h = await open(question("a"));
    await h.type("half a thought");
    await h.press(words.approvals.reject);
    expect(h.sent()).toEqual([["a", "REJECTED", undefined]]);
  });

  it("keeps the typed answer when sending fails, and clears it when it was sent", async () => {
    const h = await open(question("a"));
    await h.type("Take the blue one");
    h.net.refuse = true;
    await h.press(words.runDetail.sendAnswer);
    expect(h.field().props.value).toBe("Take the blue one");
    h.net.refuse = false;
    await h.press(words.runDetail.sendAnswer);
    expect(h.sent().at(-1)).toEqual(["a", "APPROVED", "Take the blue one"]);
    expect(h.field().props.value).toBe("");
    expect(h.text()).toContain(words.runDetail.answerSent);
  });

  it("shows the whole question", async () => {
    const start = "q".repeat(2_000);
    const h = await open(question("a", { description: start, metadata: { question: `${start} to the end` } }));
    expect(h.text()).toContain("to the end");
  });

  it("an answer stays with its question when the server lists another one first or closes it", async () => {
    const h = await open(question("a"), question("b"));
    await h.type("for a");
    h.run.approvals = [question("b"), question("a")];
    h.net.refuse = true;
    await h.press(words.runDetail.sendAnswer); // reads the run again
    expect(h.text()).toContain("Question a");
    expect(h.field().props).toMatchObject({ value: "for a", autoFocus: true });
    h.run.approvals = [question("b"), question("a", { status: "APPROVED" })];
    await h.press(words.runDetail.sendAnswer);
    expect(h.text()).toContain("Question b");
    expect(h.text()).not.toContain(words.runDetail.answerFailed);
    expect(h.field().props).toMatchObject({ value: "", autoFocus: false });
  });

  it("Enter sends once, and not while a character is still being composed", async () => {
    const h = await open(question("a"));
    await h.type("yes");
    await h.enter({ isComposing: true });
    await h.enter({}, 229); // Safari ends the composition before this key
    expect(h.sent()).toEqual([]);
    let go = () => {};
    h.net.hold = new Promise((done) => { go = done; });
    await h.enter();
    await h.enter();
    go();
    await h.settle();
    expect(h.sent()).toEqual([["a", "APPROVED", "yes"]]);
  });
});
