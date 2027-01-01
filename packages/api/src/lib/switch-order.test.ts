import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger";
import { logSwitchOrder, switchOrderNotes } from "./switch-order";

afterEach(() => vi.restoreAllMocks());

describe("switches that only work together", () => {
  it("says nothing with every switch off or with a complete pair", () => {
    expect(switchOrderNotes({})).toEqual([]);
    expect(switchOrderNotes({ EXACT_ACTION_APPROVAL: "true" })).toEqual([]);
    expect(switchOrderNotes({ EXACT_ACTION_APPROVAL: "true", PROVIDER_SPEND_CAP: "true" })).toEqual([]);
    expect(switchOrderNotes({ EXACT_ACTION_APPROVAL: "true", PROVIDER_SPEND_CAP: "true", RUN_LOOP_BUDGET: "true" })).toEqual([]);
  });

  it("names both switches when the loop limit stands without the spending limit", () => {
    const notes = switchOrderNotes({ RUN_LOOP_BUDGET: "true", EXACT_ACTION_APPROVAL: "true" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^RUN_LOOP_BUDGET is on and PROVIDER_SPEND_CAP is off: /);
  });

  it("names both switches when the spending limit stands without the exact approval", () => {
    const notes = switchOrderNotes({ PROVIDER_SPEND_CAP: "true", RUN_LOOP_BUDGET: "true" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^PROVIDER_SPEND_CAP is on and EXACT_ACTION_APPROVAL is off: /);
  });

  it("says nothing about approvals while the loop guard makes the step wait", () => {
    expect(switchOrderNotes({ PROVIDER_SPEND_CAP: "true", RUN_TOOL_LOOP: "true" })).toEqual([]);
    expect(switchOrderNotes({ PROVIDER_SPEND_CAP: "true", RUN_TOOL_LOOP: "false" })).toHaveLength(1);
    expect(switchOrderNotes({ RUN_LOOP_BUDGET: "true", RUN_TOOL_LOOP: "true" })).toHaveLength(1);
  });

  it("names both switches when connector permissions stand without the exact approval", () => {
    const notes = switchOrderNotes({ MCP_RUN_AUTHORITY: "true" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^MCP_RUN_AUTHORITY is on and EXACT_ACTION_APPROVAL is off: /);
    expect(switchOrderNotes({ MCP_RUN_AUTHORITY: "true", EXACT_ACTION_APPROVAL: "true" })).toEqual([]);
  });

  it("names both switches when connector calls always ask without the exact approval", () => {
    expect(switchOrderNotes({ CONNECTOR_CALLS_ALWAYS_ASK: "true" })).toEqual([expect.stringMatching(/^CONNECTOR_CALLS_ALWAYS_ASK is on and EXACT_ACTION_APPROVAL is off: /)]);
    expect(switchOrderNotes({ CONNECTOR_CALLS_ALWAYS_ASK: "true", EXACT_ACTION_APPROVAL: "true" })).toEqual([]);
  });

  it("names each switch the capped connector calls miss", () => {
    const all = { CAPPED_CONNECTOR_CALLS: "true", PROVIDER_SPEND_CAP: "true", MCP_SPEND_PARITY: "true", EXACT_ACTION_APPROVAL: "true", FREE_CONNECTOR_MARK: "true" };
    expect(switchOrderNotes(all)).toEqual([]);
    expect(switchOrderNotes({ ...all, MCP_SPEND_PARITY: "false" })).toEqual([expect.stringMatching(/^CAPPED_CONNECTOR_CALLS is on and MCP_SPEND_PARITY is off: /)]);
    expect(switchOrderNotes({ ...all, FREE_CONNECTOR_MARK: "false" })).toEqual([expect.stringMatching(/^CAPPED_CONNECTOR_CALLS is on and FREE_CONNECTOR_MARK is off: .* not counted/)]);
    expect(switchOrderNotes({ CAPPED_CONNECTOR_CALLS: "true" })).toHaveLength(4);
  });

  it("says that without the spend cap the mark as free is only collected", () => {
    expect(switchOrderNotes({ FREE_CONNECTOR_MARK: "true" })).toEqual([expect.stringMatching(/^FREE_CONNECTOR_MARK is on and PROVIDER_SPEND_CAP is off: /)]);
    expect(switchOrderNotes({ FREE_CONNECTOR_MARK: "true", PROVIDER_SPEND_CAP: "true", EXACT_ACTION_APPROVAL: "true" })).toEqual([]);
  });

  it("says that words with a rejection need the review they belong to", () => {
    expect(switchOrderNotes({ ARTIFACT_REVIEW_WORDS: "true" })).toEqual([expect.stringMatching(/^ARTIFACT_REVIEW_WORDS is on and ARTIFACT_REVIEW is off: /)]);
    expect(switchOrderNotes({ ARTIFACT_REVIEW_WORDS: "true", ARTIFACT_REVIEW: "true" })).toEqual([]);
  });

  it("says that the local model at a limit needs the limit", () => {
    expect(switchOrderNotes({ SPEND_CAP_LOCAL_FALLBACK: "true" })).toEqual([expect.stringMatching(/^SPEND_CAP_LOCAL_FALLBACK is on and PROVIDER_SPEND_CAP is off: /)]);
    expect(switchOrderNotes({ SPEND_CAP_LOCAL_FALLBACK: "true", PROVIDER_SPEND_CAP: "true", EXACT_ACTION_APPROVAL: "true" })).toEqual([]);
  });

  it.each(["", "TRUE", "1", "false", undefined])("counts only the literal true as on: %s", (value) => {
    expect(switchOrderNotes({ RUN_LOOP_BUDGET: value })).toEqual([]);
    expect(switchOrderNotes({ RUN_LOOP_BUDGET: "true", PROVIDER_SPEND_CAP: value })).toHaveLength(1);
  });

  it("writes one warning, or none", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    logSwitchOrder({});
    expect(warn).not.toHaveBeenCalled();
    logSwitchOrder({ RUN_LOOP_BUDGET: "true" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(switchOrderNotes({ RUN_LOOP_BUDGET: "true" })[0]);
  });

  it.each(["index.ts", "worker.ts"])("is called once at the start of %s", (file) => {
    const source = readFileSync(join(__dirname, "..", file), "utf8");
    expect(source.match(/^\s*logSwitchOrder\(\);/gm)).toHaveLength(1);
  });
});
