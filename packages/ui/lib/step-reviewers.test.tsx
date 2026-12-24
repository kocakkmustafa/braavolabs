/** EKP-08: choosing the reviewers of a step, on the real workflow page up to what it sends. Not a browser (run-cost/harness.ts). */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StepReviewers } from "../components/pipelines/StepReviewers";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";
import { movedReviewer, reviewerFailureKey, reviewersOf, setReviewers, type ReviewerChoice } from "./step-reviewers";

afterEach(() => vi.unstubAllGlobals());
const copy = messagesOf("en").app.pipelineDetail;
const words = copy.reviewers;
const PILL = words.pill.split("{")[0]!;
const CHOICE: ReviewerChoice = {
  candidates: [{ userId: "a", name: "Ada" }, { userId: "b", name: "Bo" }],
  lost: [{ userId: "c", name: "Cy" }, { userId: "gone", name: null }],
};

async function editor(config: unknown, more: { offered?: boolean; choice?: unknown; revision?: string } = {}) {
  const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, runs: [], ...(more.offered === false ? {} : { stepReviewers: true, ...(more.revision ? { stepsRevision: more.revision } : {}) }),
    steps: [{ name: "draft", agentRole: "dev", order: 0 }, { name: "send", agentRole: "dev", order: 1, config }] };
  const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE },
    get: (call) => (call.path === `/pipelines/${PIPELINE}` ? pipeline : call.path.endsWith("/reviewers") ? more.choice ?? CHOICE : []) });
  await h.mount();
  const list = h.text();
  await h.press(copy.editSteps);
  await h.settle();
  const saved = async () => {
    await h.press(copy.saveSteps);
    return h.calls.find((c) => c.method === "PATCH")!.body.steps.map((s: any) => s.config);
  };
  const press = async (label: string) => h.fire(h.all((n) => n.type === "button" && n.props["aria-label"] === label)[0]!, "onClick");
  const pick = async (row: number, value: string) => h.fire(h.all((n) => n.type === "select" && n.props["aria-label"] === words.add)[row]!, "onChange", { target: { value } });
  return { h, list, saved, press, pick };
}

describe("the editor", () => {
  it("adds, orders and removes, and keeps the other settings of the step", async () => {
    const { saved, press, pick } = await editor({ needsApproval: true });
    await pick(1, "a");
    await pick(1, "b");
    await press(`${copy.moveUp}: 2. Bo`);
    await pick(0, "a");
    await press(`${copy.remove}: 1. Ada`);
    expect(await saved()).toEqual([undefined, { needsApproval: true, orderedApprovers: ["b", "a"] }]);
  });

  it("shows who lost the right, also without a name, and lets them be removed", async () => {
    const { h, list, saved, press } = await editor({ orderedApprovers: ["c", "a", "gone"] });
    expect(list).toContain(`${PILL}3`);
    expect(h.text().split(words.lost)).toHaveLength(3);
    expect(h.text()).toContain(messagesOf("en").app.orderedReviews.unknownPerson);
    await press(`${copy.remove}: 1. Cy`);
    expect(await saved()).toEqual([undefined, { orderedApprovers: ["a", "gone"] }]);
  });

  it("a stored value that is no list can only be removed", async () => {
    const { h, saved } = await editor({ orderedApprovers: [] });
    expect(h.text()).toContain(words.unreadable);
    const alert = h.all((n) => n.props.role === "alert")[0]!;
    await h.fire(h.all((n) => n.type === "button", alert.children)[0]!, "onClick");
    expect(await saved()).toEqual([undefined, undefined]);
  });

  it("without the server's offer nothing is drawn or asked, and what is stored goes back", async () => {
    const { h, list, saved } = await editor({ orderedApprovers: ["a"] }, { offered: false });
    expect(h.text()).not.toContain(words.none);
    expect(list).not.toContain(PILL);
    expect(h.calls.some((c) => c.path.endsWith("/reviewers"))).toBe(false);
    expect(await saved()).toEqual([undefined, { orderedApprovers: ["a"] }]);
    expect(h.calls.find((c) => c.method === "PATCH")!.body).not.toHaveProperty("stepsRevision");
  });

  it("sends the state of the steps it was opened with, and says when they were changed since", async () => {
    const { h, saved } = await editor({ orderedApprovers: ["a"] }, { revision: "as-read" });
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const done = await send(url, init);
      return init.method === "PATCH" ? new Response(JSON.stringify({ error: "server words", code: "pipeline_steps_changed" }), { status: 409 }) : done;
    });
    await saved();
    expect(h.calls.find((c) => c.method === "PATCH")!.body.stepsRevision).toBe("as-read");
    expect(h.text()).toContain(words.errorChanged);
    expect(h.text()).not.toContain("server words");
    expect(h.text()).toContain(copy.saveSteps); // the editor stays open with what was typed
  });
});

it("reads and writes the setting as the server does", () => {
  for (const odd of [[], ["a", "a"], ["a", 1], "a", null, {}]) expect(reviewersOf({ orderedApprovers: odd })).toBeNull();
  for (const none of [undefined, null, [], "x", {}]) expect(reviewersOf(none)).toEqual([]);
  expect(movedReviewer(["a", "b"], 0, -1)).toEqual(["a", "b"]);
  expect(setReviewers([{ name: "x", agentRole: "d", parallel: false, config: { orderedApprovers: ["a"] } }], 0, [])).toEqual([{ name: "x", agentRole: "d", parallel: false }]);
});

it("every refusal and every state has a text in every language", () => {
  const locales = readdirSync(join(__dirname, "../messages")).map((f) => f.replace(".json", ""));
  expect(locales).toHaveLength(15);
  for (const locale of locales) {
    const own = messagesOf(locale).app.pipelineDetail.reviewers;
    for (const code of ["reviewers_invalid", "reviewer_not_allowed", "reviewer_is_requester", "reviewer_requester_unconfirmed", "pipeline_steps_changed"]) expect(own[reviewerFailureKey({ code })!]).toBeTruthy();
    for (const choice of [CHOICE, null, undefined, { candidates: [], lost: [] }]) {
      const html = renderToStaticMarkup(
        <NextIntlClientProvider locale={locale} messages={messagesOf(locale)} timeZone="UTC">
          <StepReviewers draft={[{ name: "x", agentRole: "d", parallel: false, config: { orderedApprovers: ["a", "c"] } }]} index={0} choice={choice} onChange={() => {}} />
        </NextIntlClientProvider>);
      expect(html).toContain(own.note.slice(0, 12));
    }
  }
  expect(reviewerFailureKey(new Error("x"))).toBeNull();
  expect(reviewerFailureKey(null)).toBeNull();
});
