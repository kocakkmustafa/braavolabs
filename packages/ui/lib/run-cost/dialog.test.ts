import { afterEach, describe, expect, it, vi } from "vitest";
import { type Host, messagesOf, mountScreen, PIPELINE, quoteOf, refusal } from "./harness";

const LOCALES = ["ar", "de", "en", "es", "es-419", "fr", "hi", "id", "it", "ja", "ko", "pl", "pt-BR", "tr", "zh-Hans"];
const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, steps: [] };
const get = (call: { path: string }) => (call.path === `/pipelines/${PIPELINE}` ? pipeline : []);
afterEach(() => vi.unstubAllGlobals());

async function ask(quote: unknown, locale = "en") {
  const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE }, get, locale });
  await h.mount();
  h.replies.push(refusal(quote), { status: 201, body: { id: "run-1" } });
  await h.press(messagesOf(locale).app.pipelineDetail.runNow);
  const inside = (test: (n: Host) => boolean) => h.all(test, [h.dialog()]);
  return Object.assign(h, { inside, byId: (id: string) => inside((n) => n.props["data-testid"] === id)[0] });
}

describe("cost limit dialog", () => {
  it("shows a verified limit as the amount and needs no tick", async () => {
    const h = await ask(quoteOf());
    expect(h.textOf(h.byId("run-cost-limit"))).toBe("USD 1,234.50");
    expect(h.byId("run-cost-budget")).toBeUndefined();
    expect(h.inside((n) => n.type === "input")).toEqual([]);
    expect(h.button("Approve up to USD 1,234.50 and start").props.disabled).toBe(false);
  });

  it("shows an unverified limit as unknown, the budget apart, and the reasons", async () => {
    const h = await ask(quoteOf("unverified"));
    expect(h.textOf(h.byId("run-cost-limit"))).toBe("Unknown");
    expect(h.textOf(h.byId("run-cost-budget")).replace(/\s+/g, " ")).toMatch(/USD 3\.00 .*not a guaranteed limit/);
    expect(h.inside((n) => n.type === "li").map(h.textOf)).toEqual([
      "The spend cap is off, so the budget is only checked between steps.",
      "The limit could not be verified.",
    ]);
  });

  it("says that an unbounded run has no upper limit", async () => {
    const h = await ask(quoteOf("unbounded"));
    expect(h.textOf(h.byId("run-cost-limit"))).toBe("No upper limit");
    expect(h.dialogText()).not.toMatch(/\d/); // no amount at all, and so no zero
  });

  it.each(["unverified", "unbounded"] as const)("needs the tick before an %s approval", async (status) => {
    const h = await ask(quoteOf(status));
    const approve = () => h.button("Approve without a verified limit and start");
    expect(approve().props.disabled).toBe(true);
    await h.fire(approve(), "onClick"); // even a scripted click does nothing
    expect(h.starts()).toHaveLength(1);
    const tick = () => h.inside((n) => n.type === "input")[0];
    await h.fire(tick(), "onChange", { target: { checked: true } });
    expect(approve().props.disabled).toBe(false);
    await h.fire(tick(), "onChange", { target: { checked: false } });
    expect(approve().props.disabled).toBe(true);
  });

  it("looks at the clock on the click, for a computer that slept", async () => {
    const h = await ask(quoteOf());
    h.sleep(300_000);
    await h.press("Approve up to");
    expect(h.dialogText()).toContain("This offer has expired");
    expect(h.starts()).toHaveLength(1);
  });

  it("is a labelled modal, keeps Tab inside and gives the focus back", async () => {
    const h = await ask(quoteOf("unverified"));
    const { props } = h.dialog();
    const ids = h.inside((n) => !!n.props.id).map((n) => n.props.id);
    expect(ids).toEqual(expect.arrayContaining([props["aria-labelledby"], props["aria-describedby"]]));
    const heading = h.inside((n) => n.type === "h2")[0];
    expect(h.document.activeElement).toBe(heading.el);

    const box = h.inside((n) => n.type === "input")[0];
    const cancel = h.button("Cancel", [h.dialog()]); // the last control while Approve is disabled
    const tab = async (from: Host, shiftKey: boolean) => {
      const preventDefault = vi.fn();
      await h.fire(h.dialog(), "onKeyDown", { key: "Tab", shiftKey, target: from.el, preventDefault });
      return preventDefault.mock.calls.length;
    };
    expect(await tab(cancel, false)).toBe(1);
    expect(h.document.activeElement).toBe(box.el);
    expect(await tab(box, true)).toBe(1);
    expect(h.document.activeElement).toBe(cancel.el);
    expect(await tab(heading, true)).toBe(1);
    expect(await tab(box, false)).toBe(0);

    await h.press("Cancel");
    await h.tick(1000);
    expect(h.document.activeElement).toBe(h.button("Run now").el);
  });

  it.each(LOCALES)("has every text in %s", async (locale) => {
    const copy = messagesOf(locale).app.runCost;
    for (const status of ["verified", "unverified", "unbounded"] as const) {
      const h = await ask(quoteOf(status), locale); // a missing or broken message throws in the harness
      expect(h.dialogText()).toContain(copy.title);
      expect(h.dialogText()).toContain(copy[`${status}Body`]);
      await h.tick(300_000);
      expect(h.dialogText()).toContain(copy.expired);
      vi.unstubAllGlobals();
    }
  });
});

describe("recorded approval on the run pages", () => {
  const consentedAt = "2026-12-23T12:00:00.000Z";
  const line = async (file: string, params: Record<string, string>, extra: object) => {
    const run = {
      id: "run-1",
      status: "COMPLETED",
      costUsd: 0,
      createdAt: consentedAt,
      steps: [],
      pipeline: { id: PIPELINE, name: "Weekly", company: { id: "co-1", name: "Acme" } },
      ...extra,
    };
    const h = mountScreen(file, { params, get: () => run });
    await h.mount();
    expect(h.text()).toContain("Weekly");
    const found = h.all((n) => n.props["data-testid"] === "run-cost-consent")[0];
    vi.unstubAllGlobals();
    return found ? h.textOf(found) : null;
  };
  it.each<[string, Record<string, string>]>([
    ["components/runs/RunDetailLegacy.tsx", { id: "run-1" }],
    ["app/companies/[id]/runs/[runId]/page.tsx", { id: "co-1", runId: "run-1" }],
    ["components/job/JobWorkspace.tsx", { id: "run-1" }],
  ])("%s", async (file, params) => {
    const show = (costConsent: unknown) => line(file, params, { costConsent });
    expect(await show({ status: "verified", upperBoundUsd: "2.500000", taskBudgetUsd: "2.500000", consentedAt })).toMatch(
      /^Cost approved up to USD 2\.50 on .*2026/,
    );
    expect(await show({ status: "unverified", upperBoundUsd: null, taskBudgetUsd: "3.000000", consentedAt })).toMatch(
      /^Cost approved without a verified limit on .*2026/,
    );
    expect(await show(null)).toBeNull();
    expect(await line(file, params, {})).toBeNull();
  });
});
