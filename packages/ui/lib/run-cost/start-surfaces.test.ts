import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../store";
import { mountScreen, PIPELINE, PLAN_HASH, quoteOf, refusal } from "./harness";

const TITLE = "Confirm this run's cost limit";
const APPROVE = "Approve up to USD 1,234.50 and start";
const MESSAGE = "Prepare the weekly sales report";
const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, status: "active", steps: [{ name: "Collect", agentRole: "writer", order: 1 }], runs: [], companyId: "co-1" };
const company = { id: "co-1", name: "Acme", status: "ACTIVE", agents: [], pipelines: [pipeline] };
const card = {
  title: "Report",
  goal: "Weekly report",
  risk: "low",
  steps: [{ title: "Collect", needsApproval: false, risk: "low" }],
  estimate: { costUsd: { low: null, high: null }, priced: false },
};
const get = (call: { path: string }) => {
  if (call.path === "/jobs/plan") return { intent: "job", card, planHash: PLAN_HASH };
  if (call.path === "/companies") return [company];
  if (call.path === "/companies/co-1") return company;
  if (call.path === `/pipelines/${PIPELINE}`) return pipeline;
  if (call.path === "/pipelines") return [pipeline];
  if (call.path.startsWith("/dashboard/runs")) return { runs: [], total: 0 };
  return [];
};
type Screen = ReturnType<typeof mountScreen>;
type Surface = {
  name: string;
  file: string;
  params: Record<string, string>;
  run: string;
  open: (h: Screen) => Promise<void>;
  plan: boolean;
};
const describeJob = (h: Screen) => h.fire(h.all((n) => n.type === "textarea")[0], "onChange", { target: { value: MESSAGE } });

const surfaces: Surface[] = [
  { name: "pipeline list", file: "app/pipelines/page.tsx", params: {}, run: "Run", open: async () => {}, plan: false },
  {
    name: "pipeline page",
    file: "app/pipelines/[id]/page.tsx",
    params: { id: PIPELINE },
    run: "Run now",
    open: async () => {},
    plan: false,
  },
  {
    name: "company page",
    file: "app/companies/[id]/page.tsx",
    params: { id: "co-1" },
    run: "play_arrow",
    open: (h: Screen) => h.press("Pipelines"),
    plan: false,
  },
  { name: "first run", file: "components/start/FirstRun.tsx", params: {}, run: "Start the first run", open: async () => {}, plan: false },
  {
    name: "plan card, intent bar",
    file: "components/start/StartIntent.tsx",
    params: {},
    run: "Run ▸",
    open: async (h: Screen) => {
      await describeJob(h);
      await h.fire(h.all((n) => n.props.role === "radio" && h.textOf(n).includes("Job"))[0], "onClick");
      await h.fire(h.all((n) => n.type === "form")[0], "onSubmit");
    },
    plan: true,
  },
  {
    name: "plan card, legacy",
    file: "components/start/StartLegacy.tsx",
    params: {},
    run: "Run",
    open: async (h: Screen) => {
      await describeJob(h);
      await h.press("Suggest a plan");
    },
    plan: true,
  },
];
afterEach(() => vi.unstubAllGlobals());

describe.each(surfaces)("$name", ({ file, params, run, open, plan }) => {
  const mount = async () => {
    const h = mountScreen(file, { params, get });
    await h.mount();
    await open(h);
    return h;
  };
  const quote = (status?: Parameters<typeof quoteOf>[0], extra = {}) =>
    quoteOf(status, { ...(plan ? { pipelineId: null, planHash: PLAN_HASH } : {}), ...extra });
  const started = { status: 201, body: plan ? { runId: "run-1" } : { id: "run-1" } };
  /** The request as it is without the feature. */
  const plain = (h: Screen) =>
    plan
      ? {
          method: "POST",
          path: "/jobs/start",
          body: { message: MESSAGE, planHash: PLAN_HASH, idempotencyKey: h.starts()[0].body.idempotencyKey },
        }
      : { method: "POST", path: `/pipelines/${PIPELINE}/run`, body: { input: {} } };

  it("sends one unchanged request when the server does not ask", async () => {
    const h = await mount();
    h.replies.push(started);
    await h.press(run);
    expect(h.starts()).toEqual([plain(h)]);
    if (plan) expect(h.starts()[0].body.idempotencyKey).toEqual(expect.stringMatching(/.{16}/));
    expect(h.dialog()).toBeUndefined();
  });

  it("starts again once, with exactly the shown offer, after Approve", async () => {
    const h = await mount();
    const q = quote();
    h.replies.push(refusal(q), started);
    await h.press(run);
    expect(h.dialogText()).toContain(TITLE);
    expect(h.starts()).toHaveLength(1);
    await h.press(APPROVE, 2); // a double click
    const first = plain(h);
    const costConsent = { quoteId: q.quoteId, upperBoundUsd: "1234.500000" };
    expect(h.starts()).toEqual([first, { ...first, body: { ...first.body, costConsent } }]);
    expect(h.dialog()).toBeUndefined();
  });

  it("starts nothing on Cancel or Escape, and can be tried again", async () => {
    const h = await mount();
    h.replies.push(refusal(quote()), refusal(quote()), started);
    await h.press(run);
    await h.press("Cancel");
    expect(h.dialog()).toBeUndefined();
    await h.press(run);
    await h.fire(h.dialog(), "onCancel");
    expect(h.dialog()).toBeUndefined();
    expect(h.starts()).toHaveLength(2);
    expect(h.text()).not.toMatch(/Failed to start|could not be/);
    await h.press(run);
    const first = plain(h);
    expect(h.starts()).toEqual([first, first, first]); // for a plan: the same idempotency key too
  });

  it("asks again when the offer went stale", async () => {
    const h = await mount();
    const [a, b] = [quote(), quote("unverified")];
    h.replies.push(refusal(a), refusal(b, "cost-consent-stale"), started);
    await h.press(run);
    await h.press(APPROVE);
    expect(h.dialogText()).toContain("The limit changed or the offer ran out, and nothing was started.");
    await h.settle();
    expect(h.starts()).toHaveLength(2); // never automatic
    await h.fire(h.all((n) => n.props.type === "checkbox", [h.dialog()])[0], "onChange", { target: { checked: true } });
    await h.press("Approve without a verified limit and start");
    expect(h.starts()).toHaveLength(3);
    expect(h.starts()[2].body).toEqual({ ...plain(h).body, costConsent: { quoteId: b.quoteId, upperBoundUsd: null } });
  });

  it("says so and starts nothing when the offer cannot be read", async () => {
    const h = await mount();
    h.replies.push(refusal(quote("verified", plan ? { planHash: `v1:${"c".repeat(64)}` } : { pipelineId: "pipe-2" })));
    await h.press(run);
    expect(h.dialogText()).toContain("could not be read. Nothing was started.");
    await h.press("Close");
    expect(h.dialog()).toBeUndefined();
    expect(h.starts()).toHaveLength(1);
  });

  it("sends one request for a double click", async () => {
    const h = await mount();
    h.replies.push(refusal(quote()));
    await h.press(run, 2);
    expect(h.starts()).toHaveLength(1);
    expect(h.all((n) => n.type === "dialog")).toHaveLength(1);
  });

  it("starts nothing when the person leaves or another session begins", async () => {
    const h = await mount();
    h.replies.push(refusal(quote()));
    await h.press(run);
    await h.unmount();
    expect(h.starts()).toHaveLength(1);

    const other = await mount();
    other.replies.push(refusal(quote()));
    await other.press(run);
    expect(other.dialogText()).toContain(TITLE);
    useAppStore.getState().setAuth(randomUUID(), "tenant-b", randomUUID());
    await other.rerender();
    expect(other.dialog()).toBeUndefined();
    expect(other.starts()).toHaveLength(1);
  });

  it("starts nothing after the offer expired", async () => {
    const h = await mount();
    h.replies.push(refusal(quote()));
    await h.press(run);
    await h.tick(300_000);
    expect(h.dialogText()).toContain("This offer has expired and nothing was started.");
    expect(() => h.button(APPROVE)).toThrow();
    await h.press("Close");
    expect(h.starts()).toHaveLength(1);
  });

  it("does not hide a failure of the approved start", async () => {
    const h = await mount();
    h.replies.push(refusal(quote()), { status: 500, body: { error: "boom" } });
    await h.press(run);
    const before = h.text();
    await h.press(APPROVE);
    expect(h.starts()).toHaveLength(2);
    if (plan || file === "components/start/FirstRun.tsx") expect(h.all((n) => n.props.role === "alert" && h.textOf(n).trim() !== "")).not.toHaveLength(0);
    else if (file === "app/pipelines/[id]/page.tsx") {
      const error = h.all((n) => n.type === "p" && n.props.style?.color === "var(--color-error)").map(h.textOf);
      expect(error).toHaveLength(1);
      expect(before).not.toContain(error[0]);
    } else expect(h.dialogText()).toContain("The start request failed.");
  });
});
