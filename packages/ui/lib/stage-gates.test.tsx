import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { GatePill, StageGateFields, WaitingForLine } from "../components/pipelines/StageGates";
import { draftFrom, hasGate, setMilestone, setStageApproval, stageHasApproval, spreadApproval, stageOf, stepsToSave, withoutStep, withStepMoved, type StepDraft } from "./stage-gates";

const MESSAGES = join(__dirname, "../messages");
const read = (locale: string) => JSON.parse(readFileSync(join(MESSAGES, `${locale}.json`), "utf8"));
const draw = (node: React.ReactNode, locale = "en") => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={read(locale)} timeZone="UTC">{node}</NextIntlClientProvider>);
const step = (name: string, order: number, config?: unknown) => ({ name, agentRole: "dev", order, ...(config === undefined ? {} : { config }) });
const nameless = (i: number) => `Step ${i + 1}`;
const save = (draft: StepDraft[], gates = true) => stepsToSave(draft, nameless, gates);

describe("AJS-09 the step editor keeps what it does not show", () => {
  it("a renamed step keeps its other settings, with the gates on or off", () => {
    const stored = [step("b", 4, { needsApproval: true, orderedApprovers: ["x"] }), step("a", 1, { milestone: "yes" }), step("c", 4)];
    const draft = draftFrom(stored);
    expect(draft.map((s) => [s.name, s.parallel])).toEqual([["a", false], ["b", false], ["c", true]]);
    draft[1] = { ...draft[1], name: "renamed" };
    expect(save(draft, false)).toEqual([step("a", 0, { milestone: "yes" }), step("renamed", 1, { needsApproval: true, orderedApprovers: ["x"] }), step("c", 1)]);
    // On, the server takes true or nothing: what counted as set is written as true.
    expect(save(draft)[0]).toEqual(step("a", 0, { milestone: true }));
    expect(save(draft)[1].config).toEqual({ needsApproval: true, orderedApprovers: ["x"] });
  });

  it("a config that is not an object sets nothing and is not sent (the server takes objects only)", () => {
    for (const odd of ["approveBefore", ["milestone"], null, 3]) expect(save(draftFrom([step("a", 0, odd)]))).toEqual([step("a", 0)]);
  });

  it("reads a gate as the server does: anything but an explicit no", () => {
    for (const v of [true, 1, "yes", "off", {}, []]) expect(hasGate({ milestone: v }, "milestone")).toBe(true);
    for (const v of [false, 0, null, undefined, "", " No ", "false", "0"]) expect(hasGate({ milestone: v }, "milestone")).toBe(false);
  });
});

describe("AJS-09 the form", () => {
  const draft = draftFrom([step("plan", 0), step("build", 1), step("docs", 1), step("send", 2)]);

  it("an approval belongs to the whole stage; taking it back leaves nothing behind", () => {
    const on = setStageApproval(draft, 1, true);
    expect(save(on).map((s) => s.config)).toEqual([undefined, { approveBefore: true }, { approveBefore: true }, undefined]);
    // Without "build", "docs" is the stage: the approval stays with it and does not reach "plan".
    expect(save(withoutStep(on, 1))).toEqual([step("plan", 0), step("docs", 1, { approveBefore: true }), step("send", 2)]);
    expect(save(withoutStep(on, 2))[1].config).toEqual({ approveBefore: true });
    expect(save(setStageApproval(on, 2, false))).toEqual(save(draft));
  });

  it("an approval stored on one step holds for the rest of its stage when that step goes", () => {
    const loaded = spreadApproval(draftFrom([step("plan", 0), step("build", 1, { approveBefore: "yes" }), step("docs", 1)]));
    expect(save(withoutStep(loaded, 1))).toEqual([step("plan", 0), step("docs", 1, { approveBefore: true })]);
    // Merged into an approved stage: also after the step that carried the approval is gone.
    const merged = spreadApproval(setStageApproval(draftFrom([step("a", 0), step("b", 1), step("c", 2)]), 1, true).map((s, i) => (i === 2 ? { ...s, parallel: true } : s)));
    expect(save(withoutStep(merged, 1))).toEqual([step("a", 0), step("c", 1, { approveBefore: true })]);
  });

  // Rows as the editor shows them: "|" between stages, "*" where a person is asked first.
  const show = (d: StepDraft[]) => d.map((s, i) => `${i === 0 ? "" : s.parallel ? "," : " | "}${s.name}${stageHasApproval(d, i) ? "*" : ""}`).join("");
  const move = (d: StepDraft[], i: number, dir: -1 | 1) => spreadApproval(withStepMoved(d, i, dir));

  it("a deleted or moved step takes no other stage's approval along and leaves none behind", () => {
    const d = setStageApproval(draftFrom([step("draft", 0), step("send", 1), step("notify", 1)]), 1, true);
    expect(show(d)).toBe("draft | send*,notify*");
    expect(show(spreadApproval(withoutStep(d, 1)))).toBe("draft | notify*");
    expect(show(spreadApproval(withoutStep(d, 0)))).toBe("send*,notify*");
    const down = move(d, 1, 1);
    expect(show(down)).toBe("draft | notify*,send*");
    expect(move(down, 2, -1)).toEqual(d);
    expect(show(move(d, 1, -1))).toBe("send* | draft | notify*");
    expect(show(move(d, 0, 1))).toBe("send*,notify* | draft");
    expect(move(move(d, 0, 1), 2, -1)).toEqual(d);
    const more = spreadApproval(draftFrom([step("draft", 0), step("send", 1, { approveBefore: true }), step("notify", 1), step("file", 2), step("log", 2)]));
    expect(show(move(more, 2, 1))).toBe("draft | send* | file,log | notify*");
    // At the ends nothing moves.
    expect(move(d, 0, -1)).toEqual(d);
    expect(move(d, 2, 1)).toEqual(d);
  });

  it("whatever is deleted or moved, every other setting of a step and whether a person is asked first stay the same", () => {
    const asked = (d: StepDraft[]) => Object.fromEntries(d.map((s, i) => [s.name, stageHasApproval(d, i)]));
    const stages = (d: StepDraft[]) => d.map((s, i) => [s.name, stageOf(d, i)]);
    const names = ["a", "b", "c", "e", "f"];
    for (let flags = 0; flags < 2 ** 9; flags++) {
      const start = spreadApproval(names.map((name, i) => ({ name, agentRole: "dev", parallel: i > 0 && !!(flags >> (i - 1) & 1),
        config: { own: name, ...(flags >> (i + 4) & 1 ? { approveBefore: true } : {}) } })));
      const before = asked(start);
      for (let i = 0; i < names.length; i++) {
        const { [names[i]]: _gone, ...rest } = before;
        expect(asked(spreadApproval(withoutStep(start, i)))).toEqual(rest);
        for (const dir of [-1, 1] as const) {
          const after = move(start, i, dir);
          expect(asked(after)).toEqual(before);
          expect(after.every((s) => s.config?.own === s.name)).toBe(true);
          expect(after[0].parallel).toBe(false);
          // The rows that were not moved run beside the same rows as before.
          expect(stages(withoutStep(after, after.findIndex((s) => s.name === names[i])))).toEqual(stages(withoutStep(start, i)));
        }
      }
    }
  });

  it("without gates: a deleted first step frees the rest of its stage, a move joins nothing", () => {
    const d = draftFrom([step("a", 0), step("b", 1), step("c", 1), step("e", 2)]);
    expect(show(withoutStep(d, 1))).toBe("a | c | e");
    expect(show(withoutStep(d, 0))).toBe("b,c | e");
    expect(show(withStepMoved(d, 2, 1))).toBe("a | b | e | c");
    expect(show(withStepMoved(d, 3, -1))).toBe("a | e | b,c");
    expect(show(withStepMoved(draftFrom([step("a", 0), step("b", 1), step("c", 2)]), 1, -1))).toBe("b | a | c");
    // Past a whole stage, and back.
    expect(show(withStepMoved(d, 0, 1))).toBe("b,c | a | e");
    expect(withStepMoved(withStepMoved(d, 0, 1), 2, -1)).toEqual(d);
  });

  it("steps stored without an order keep their stages", () => {
    const loose = [{ name: "a", agentRole: "dev" }, { name: "b", agentRole: "dev" }] as never;
    expect(save(draftFrom(loose)).map((s) => s.order)).toEqual([0, 1]);
  });

  it("a milestone belongs to one step", () => {
    const on = setMilestone(draft, 2, true);
    expect(save(on).map((s) => s.config)).toEqual([undefined, undefined, { milestone: true }, undefined]);
    expect(save(setMilestone(on, 2, false))).toEqual(save(draft));
    expect(draft.map((_, i) => stageOf(draft, i))).toEqual([0, 1, 1, 2]);
  });

  it("names the plan and the delivery, offers one approval for a stage, and labels every box", () => {
    const row = (i: number, d = draft) => draw(<StageGateFields draft={d} index={i} onChange={() => {}} />);
    expect(row(0)).toContain("approves the plan before");
    expect(row(1)).toContain("A person approves before this stage starts");
    expect(row(2)).not.toContain("approves");
    expect(row(3)).toContain("approves the delivery before");
    for (const [i, boxes] of [[0, 2], [1, 2], [2, 1], [3, 2]] as const) {
      expect(row(i).match(/<label[^>]*><input type="checkbox"/g)).toHaveLength(boxes);
      expect(row(i)).toContain("<legend");
      expect(row(i)).not.toContain('checked=""');
    }
    expect(row(3)).not.toContain("nothing waits");
    const last = row(3, setMilestone(draft, 3, true));
    expect(last).toContain("nothing waits for this check");
    expect(last).toContain('checked=""');
  });

  it("the run says what it waits for, and nothing for an answer it does not know", () => {
    expect(draw(<WaitingForLine value={{ kind: "milestone", name: "design" }} />)).toContain("independent check of “design”");
    expect(draw(<WaitingForLine value={{ kind: "milestone", name: null }} />)).toContain("waiting for an independent check");
    for (const v of [undefined, null, "milestone", {}, { kind: "other" }]) expect(draw(<WaitingForLine value={v} />)).toBe("");
  });

  it("every language has every text, its own words and the same placeholders", () => {
    const en = read("en").app.pipelineDetail.gates as Record<string, string>;
    const files = readdirSync(MESSAGES).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const locale of files) {
      const own = read(locale).app.pipelineDetail.gates as Record<string, string>;
      expect(Object.keys(own), locale).toEqual(Object.keys(en));
      for (const key of Object.keys(en)) {
        expect(own[key].includes("{name}"), `${locale} ${key}`).toBe(en[key].includes("{name}"));
        if (locale !== "en") expect(own[key], `${locale} ${key}`).not.toBe(en[key]);
      }
      expect(draw(<><GatePill kind="milestone" /><GatePill kind="approval" /></>, locale)).toContain(own.pillApproval);
    }
  });
});
