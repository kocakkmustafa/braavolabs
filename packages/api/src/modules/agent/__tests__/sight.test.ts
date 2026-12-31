import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toAnthropicMessages, type ChatMessage } from "../../../services/ai-client";
import { modelText } from "../../../lib/model-text";
import { measureCall } from "../../spend-cap/route-policy";
import { Turns } from "../../run/computer-turns";
import { covers } from "../../run/computer-scope";
import { answers } from "../../run/proposal-end";
import { attachedWords, canCarryPicture, lookTool, Picture, Sight } from "../sight";

// BIL-02, docs/computer-look.md: one picture, one request, one company. Bytes are made up.
const claude = { provider: "ANTHROPIC" } as const;
const other = { provider: "GROQ" } as const;
const bytes = randomBytes(48);
const facts = { number: 1, width: 16, height: 12, pngSha256: "ab".repeat(32), app: "a.b", window: "List", computerId: null };
const shown = () => new Picture(facts, Buffer.from(bytes));
const talk = (number = 1): ChatMessage[] => [
  { role: "user", content: "write" },
  { role: "assistant", content: "", toolCalls: [{ id: "c1", name: lookTool, argumentsJson: "{}" }] },
  { role: "tool", toolCallId: "c1", content: JSON.stringify({ status: "looked", message: answers.looked, picture: { number } }) },
];
const carried = (messages: ChatMessage[]) => messages.flatMap(m => m.image?.base64() ?? []);
afterEach(() => { vi.unstubAllEnvs(); });

describe("the picture of a look", () => {
  it("goes out once, at the answer of its look, and never into the messages of the loop", () => {
    const sight = new Sight(async () => true);
    const messages = talk();
    sight.hold(shown());
    const sending = sight.project(messages, claude);
    expect(sending.map(m => Boolean(m.image))).toEqual([false, false, true]);
    expect(carried(sending)).toEqual([bytes.toString("base64")]);
    expect(messages.some(m => m.image)).toBe(false);
    // Whatever writes the request down has its hash and size only.
    expect(JSON.stringify(sending)).toContain(facts.pngSha256);
    expect(JSON.stringify(sending)).not.toContain(bytes.toString("base64"));
    expect(sight.unused).toBe(false);
    sight.answered();
    expect(sight.unused).toBe(true);
    expect(carried(sending)).toEqual([]);
    // Later requests say that it is gone, the messages of the loop stay as they were.
    expect(sight.project(messages, claude)[2].content).toBe("Picture 1 was here and is gone. Look again if you need to see the app.");
    expect(messages).toEqual(talk());
    expect(sight.project(messages.slice(0, 1), claude)).toEqual(messages.slice(0, 1));
  });

  it("becomes the picture block of that tool answer, and says so once it was taken back", () => {
    const sight = new Sight(async () => true);
    sight.hold(shown());
    const sending = sight.project(talk(), claude);
    const last = (): unknown => (toAnthropicMessages(sending).at(-1)!.content as { content: unknown }[])[0].content;
    expect(last()).toEqual([{ type: "text", text: sending[2].content }, { type: "text", text: attachedWords },
      { type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } }]);
    // The measured size of the request covers the added words.
    expect(JSON.stringify(sending)).toContain(attachedWords);
    sight.drop();
    expect(last()).toBe("Picture 1 was taken back before it was sent. You have not seen it.");
  });

  it("the stored answer alone, as after a handoff, a resume or without tools, does not say that a picture is there", () => {
    const wire = JSON.stringify(toAnthropicMessages(talk()));
    expect(wire).toContain(answers.looked);
    expect(wire).not.toMatch(/picture is attached/i);
  });

  it("two looks in one answer: only the last is shown, and only that one says so", () => {
    const sight = new Sight(async () => true);
    const messages: ChatMessage[] = [{ role: "user", content: "write" },
      { role: "assistant", content: "", toolCalls: ["a", "b"].map(id => ({ id, name: lookTool, argumentsJson: "{}" })) },
      ...["a", "b"].map((toolCallId, n) => ({ role: "tool" as const, toolCallId, content: JSON.stringify({ status: "looked", picture: { number: n + 1 } }) }))];
    sight.hold(shown());
    sight.hold(new Picture({ ...facts, number: 2 }, Buffer.from(bytes)));
    const sending = sight.project(messages, claude);
    expect(sending.map(m => Boolean(m.image))).toEqual([false, false, false, true]);
    expect(sending[2].content).toMatch(/^Picture 1 was here and is gone/);
  });

  it("is not for another company, another address, another look or an older answer", () => {
    for (const [messages, config, address] of [[talk(), other, ""], [talk(), claude, "https://elsewhere.invalid"], [talk(2), claude, ""],
      [[...talk(), { role: "assistant", content: "" }, { role: "user", content: "more" }] as ChatMessage[], claude, ""]] as const) {
      vi.stubEnv("ANTHROPIC_BASE_URL", address);
      const sight = new Sight(async () => true);
      const picture = shown();
      sight.hold(picture);
      expect(carried(sight.project([...messages], config))).toEqual([]);
      expect(picture.base64()).toBeNull();
      sight.answered();
      expect(sight.unused).toBe(false);
    }
    expect(canCarryPicture(null)).toBe(false);
    vi.stubEnv("ANTHROPIC_BASE_URL", "");
    expect(canCarryPicture(claude)).toBe(true);
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    expect(canCarryPicture(claude)).toBe(false);
  });

  // Together with EK1-06. With that switch on no picture is offered; the text beside one would leave with marks all the same.
  it("masking covers the text beside a picture and keeps the picture, its size and its taking back", () => {
    const messages = talk();
    messages[2].content = JSON.stringify({ status: "looked", window: "Mail to ada@example.com", picture: { number: 1 } });
    const sight = new Sight(async () => true);
    sight.hold(shown());
    const sending = sight.project(messages, claude);
    const plain = measureCall({ system: "s", messages: sending, maxOutputTokens: 10 });
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    const { messages: sent } = modelText("s", sending);
    const wire = JSON.stringify(toAnthropicMessages(sent));
    expect(wire).not.toContain("ada@example.com");
    expect(wire).toContain(bytes.toString("base64"));
    const masked = measureCall({ system: "s", messages: sending, maxOutputTokens: 10 });
    expect(plain.imageTokens).toBeGreaterThan(0);
    expect(masked.imageTokens).toBe(plain.imageTokens);
    expect(masked.inputBytes).not.toBe(plain.inputBytes);
    sight.drop();
    expect(JSON.stringify(toAnthropicMessages(sent))).not.toContain(bytes.toString("base64"));
    sight.hold(shown());
    expect(carried(sight.project(messages, claude))).toEqual([]);
  });

  it("is taken back when masking began after the request was built", async () => {
    const sight = new Sight(async () => true);
    sight.hold(shown());
    const sending = sight.project(talk(), claude);
    await sight.recheck();
    expect(carried(sending)).toHaveLength(1);
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    await sight.recheck();
    expect(carried(sending)).toEqual([]);
  });

  it.each([["not allowed any more", async () => false], ["not known", async () => { throw new Error("database"); }]] as const)(
    "is taken back right before the send: %s", async (_name, allowed) => {
      const asked = vi.fn(allowed);
      const sight = new Sight(asked);
      sight.hold(shown());
      const sending = sight.project(talk(), claude);
      await sight.recheck();
      expect(asked).toHaveBeenCalledWith(facts);
      expect(carried(sending)).toEqual([]);
      expect(JSON.stringify(toAnthropicMessages(sending))).toContain("was taken back");
      expect(JSON.stringify(toAnthropicMessages(sending))).not.toMatch(/picture is attached/i);
      sight.answered();
      expect(sight.unused).toBe(false);
    });
});

it("a scope covers what was asked for only with its app, its window and its computer", () => {
  const [mine, second] = [randomUUID(), randomUUID()];
  const asked = { app: "a.b", window: "List", computerId: mine };
  for (const scope of [{ apps: ["a.b"] }, { apps: ["c.d", "a.b"], window: "List", computerId: mine }]) expect(covers(scope, asked)).toBe(true);
  for (const scope of [{ apps: ["c.d"] }, { apps: ["a.b"], window: "Other" }, { apps: ["a.b"], computerId: second }]) expect(covers(scope, asked)).toBe(false);
});

describe("the supervisor: one look, one action", () => {
  const seen = (turns: Turns) => { turns.looked(); turns.sight!.hold(shown()); turns.sight!.project(talk(), claude); turns.sight!.answered(); };
  it("asks for a look before every action, and lets an action use it up", () => {
    const turns = new Turns(new Sight(async () => true));
    turns.sight!.project(talk(), claude);
    expect(turns.mayAct()).toBe("look_first");
    turns.looked();
    turns.sight!.hold(shown());
    // In the same answer of the model: it has not seen the picture yet.
    expect(turns.mayAct()).toBe("look_first");
    turns.sight!.project(talk(), claude);
    turns.sight!.answered();
    expect(turns.mayAct()).toBeNull();
    turns.acted("declined");
    expect(turns.mayAct()).toBeNull();
    for (const status of ["done", "sent", "failed", "unknown"] as const) {
      turns.acted(status);
      expect(turns.mayAct()).toBe("look_first");
      seen(turns);
      expect(turns.mayAct()).toBeNull();
    }
  });
  it("two looks in a row at most, none after the owner's no, none for a model that cannot be shown one", () => {
    const turns = new Turns(new Sight(async () => true));
    expect(turns.mayLook()).toBe("cannot_see");
    turns.sight!.project(talk(), other);
    expect(turns.mayLook()).toBe("cannot_see");
    turns.sight!.project(talk(), claude);
    expect(turns.mayLook()).toBeNull();
    seen(turns);
    seen(turns);
    expect(turns.mayLook()).toBe("look_enough");
    turns.acted("done");
    expect(turns.mayLook()).toBeNull();
    turns.blind = true;
    expect(turns.mayLook()).toBe("look_declined");
  });
  it("a loop that starts again has seen nothing; without the owner's tick an action is asked for as before", () => {
    const turns = new Turns(new Sight(async () => true));
    seen(turns);
    turns.sight!.begin();
    expect(turns.mayAct()).toBe("look_first");
    expect(new Turns().mayAct()).toBeNull();
    expect(new Turns().mayLook()).toBe("not_allowed");
  });
});
