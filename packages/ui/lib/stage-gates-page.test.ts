/** AJS-09: the buttons of the real workflow page, up to what it sends. Not a browser (run-cost/harness.ts). */
import { afterEach, expect, it, vi } from "vitest";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";

afterEach(() => vi.unstubAllGlobals());
const copy = messagesOf("en").app.pipelineDetail;
const gated = { approveBefore: true };

async function edit(press: string, row: number) {
  const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, stageGates: true, runs: [], steps: [
    { name: "draft", agentRole: "dev", order: 0 }, { name: "send", agentRole: "dev", order: 1, config: gated }, { name: "notify", agentRole: "dev", order: 1 },
  ] };
  const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE }, get: (call) => (call.path === `/pipelines/${PIPELINE}` ? pipeline : []) });
  await h.mount();
  await h.press(copy.editSteps);
  await h.fire(h.all((n) => n.type === "button" && n.props["aria-label"] === press)[row], "onClick");
  await h.press(copy.saveSteps);
  return h.calls.find((c) => c.method === "PATCH")!.body.steps.map((s: any) => [s.name, s.order, s.config]);
}

it("removing the first step of an approved stage keeps the approval there", async () => {
  expect(await edit(copy.remove, 1)).toEqual([["draft", 0, undefined], ["notify", 1, gated]]);
});

it("moving it inside its stage or out of it gives no approval to the draft", async () => {
  expect(await edit(copy.moveDown, 1)).toEqual([["draft", 0, undefined], ["notify", 1, gated], ["send", 1, gated]]);
  expect(await edit(copy.moveUp, 1)).toEqual([["send", 0, gated], ["draft", 1, undefined], ["notify", 2, gated]]);
});
