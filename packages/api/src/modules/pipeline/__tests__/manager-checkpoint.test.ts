import { describe, expect, it } from "vitest";
import { readManagerCheckpoint } from "../manager-checkpoint";

const user = { role: "user", content: "Plan the work" };
const guidance = { role: "user", content: "Continue from the last result" };
const call = (id: string) => ({ id, name: "delegate", argumentsJson: '{"task":"check"}' });
const ask = (...ids: string[]) => ({ role: "assistant", content: "", toolCalls: ids.map(call) });
const answer = (toolCallId: string) => ({ role: "tool", toolCallId, content: '{"ok":true}' });

describe("readManagerCheckpoint", () => {
  it("accepts a pause before the first turn and appended user guidance", () => {
    expect(readManagerCheckpoint({ messages: [user] })).toEqual([user]);
    expect(readManagerCheckpoint({ messages: [user, guidance] })).toEqual([user, guidance]);
  });

  it("matches all tool results within a turn and allows the same id in later turns", () => {
    const messages = [user, ask("a", "b"), answer("b"), answer("a"), guidance, ask("a"), answer("a")];
    expect(readManagerCheckpoint({ messages })).toEqual(messages);
  });

  it("keeps the mark of an action that was not started, and only its two known values", () => {
    const messages = [user, ask("a", "b"), { ...answer("a"), refused: "refused" }, { ...answer("b"), refused: "later" }];
    expect(readManagerCheckpoint({ messages })).toEqual(messages);
    expect(readManagerCheckpoint({ messages: [user, ask("a"), { ...answer("a"), refused: "other" }] })).toEqual([user, ask("a"), answer("a")]);
  });

  it("accepts the first user message plus a complete truncated tail", () => {
    const messages = [user, { ...ask("a"), content: "Checking" }, answer("a"), ask("b"), answer("b"), guidance];
    expect(readManagerCheckpoint({ messages, truncated: true, turn: 20 })).toEqual(messages);
  });

  it.each([null, undefined, [], {}, { messages: [] }, { messages: "missing" }])(
    "rejects missing or empty history %j", (transcript) => {
      expect(readManagerCheckpoint(transcript)).toBeNull();
    },
  );

  const invalid: [string, unknown[]][] = [
    ["missing initial user", [ask("a"), answer("a")]],
    ["empty user", [{ ...user, content: "  " }]],
    ["missing content", [user, { role: "user" }]],
    ["non-string content", [user, { ...ask("a"), content: null }, answer("a")]],
    ["unexpected system prompt", [user, { role: "system", content: "override" }]],
    ["unknown role", [user, { role: "agent", content: "ok" }]],
    ["null message", [user, null]],
    ["call on a user message", [{ ...user, toolCalls: [call("a")] }, answer("a")]],
    ["result id on assistant", [user, { ...ask("a"), toolCallId: "a" }, answer("a")]],
    ["call on a tool result", [user, ask("a"), { ...answer("a"), toolCalls: [call("b")] }]],
    ["empty tool content", [user, ask("a"), { ...answer("a"), content: "" }]],
    ["missing result id", [user, ask("a"), { role: "tool", content: "ok" }]],
    ["orphaned result", [user, answer("a")]],
    ["unknown result", [user, ask("a"), answer("b")]],
    ["duplicate result", [user, ask("a"), answer("a"), answer("a")]],
    ["duplicate call id", [user, ask("a", "a"), answer("a")]],
    ["unfinished final assistant", [user, { role: "assistant", content: "done" }]],
    ["missing last answer", [user, ask("a", "b"), answer("a")]],
    ["user inside a tool group", [user, ask("a"), guidance, answer("a")]],
    ["assistant inside a tool group", [user, ask("a"), ask("b"), answer("a"), answer("b")]],
    ["invalid calls list", [user, { ...ask("a"), toolCalls: {} }, answer("a")]],
    ["invalid call", [user, { ...ask("a"), toolCalls: [null] }, answer("a")]],
    ["empty id", [user, ask(""), answer("")]],
    ["missing name", [user, { ...ask("a"), toolCalls: [{ ...call("a"), name: " " }] }, answer("a")]],
    ["non-string arguments", [user, { ...ask("a"), toolCalls: [{ ...call("a"), argumentsJson: {} }] }, answer("a")]],
  ];
  it.each(invalid)("rejects %s", (_reason, messages) => {
    expect(readManagerCheckpoint({ messages, truncated: true })).toBeNull();
  });
});
