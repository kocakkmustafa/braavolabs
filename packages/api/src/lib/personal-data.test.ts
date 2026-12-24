import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionResult, ChatMessage } from "../services/ai-client";
import { hasPersonalData, personalDataMask } from "./personal-data";
import { modelText } from "./model-text";

const one = (text: string) => personalDataMask([text]).mask(text);
const answer = (content: string, argumentsJson?: string): ChatCompletionResult => ({
  content, inputTokens: 1, outputTokens: 1, model: "m", provider: "CUSTOM", ...(argumentsJson ? { toolCalls: [{ id: "1", name: "t", argumentsJson }] } : {}),
});
afterEach(() => vi.unstubAllEnvs());

describe("what is found", () => {
  it.each([
    ["Write to ada.l+x@mail.example.co.uk.", "Write to [EMAIL_1]."],
    ["<şule@örnek.com>;b@x.io", "<[EMAIL_1]>;[EMAIL_2]"],
    ["+90 532 123 45 67, 0532 123 45 67 or 05321234567", "[PHONE_1], [PHONE_2] or [PHONE_3]"],
    ["(0532) 123 45 67 / 532 123 45 67", "[PHONE_1] / [PHONE_2]"],
    ["05321234567 05329876543", "[PHONE_1] [PHONE_2]"],
    ["(415) 555-2671, 415-555-2671, +1 (415) 555-2671", "[PHONE_1], [PHONE_2], [PHONE_3]"],
    ["020 7946 0958; 06 12 34 56 78; 030-1234567", "[PHONE_1]; [PHONE_2]; [PHONE_3]"],
    ["IBAN TR33 0006 1005 1978 6457 8413 26 AND DE89370400440532013000.", "IBAN [IBAN_1] AND [IBAN_2]."],
    ["card 4111 1111 1111 1111 exp 12/27, 5500005555555559, 3782-822463-10005", "card [CARD_1] exp 12/27, [CARD_2], [CARD_3]"],
    ["TC 10000000146.", "TC [ID_1]."],
    ["a@b.co and a@b.co", "[EMAIL_1] and [EMAIL_1]"],
  ])("%s", (text, masked) => {
    const mask = personalDataMask([text]);
    expect(mask.mask(text)).toBe(masked);
    expect(mask.restore(masked)).toBe(text);
    expect(hasPersonalData(text)).toBe(true);
  });

  it.each([
    "Revenue 5368709120 of 1234567890 on 01.02.2024 15:30, 2026-12-24 10:00, 01-02-2024",
    "3.14159265358979, 0.5321234567, 12 345 678 901, v1.2.3, 192.168.10.200, 1700000000000",
    "9f8b7c6d-1234-4234-8234-0532abcdef12, 4111111111111112, 12345678901, TR34 0006 1005 1978 6457 8413 26",
    "@ada, name@host, a @ b.com, order 20241224001",
  ])("not a value of a person: %s", (text) => {
    expect(one(text)).toBe(text);
    expect(hasPersonalData(text)).toBe(false);
  });

  it("in JSON text an escape is never part of the value", () => {
    const text = JSON.stringify({ a: "to:\nada@x.com\t05321234567\r+905321234567\\ TR330006100519786457841326" });
    const mask = personalDataMask([text]);
    const masked = mask.mask(text);
    expect(JSON.parse(masked).a).toBe("to:\n[EMAIL_1]\t[PHONE_1]\r[PHONE_2]\\ [IBAN_1]");
    expect(mask.restore("[EMAIL_1]")).toBe("ada@x.com");
    expect(mask.restore(masked)).toBe(text);
  });

  it("a mark that already stands in the text keeps its own meaning, and an unknown one stays", () => {
    const text = "[EMAIL_1] [emailx_7] is not ada@x.com";
    const mask = personalDataMask([text]);
    expect(mask.mask(text)).toBe("[EMAIL_1] [emailx_7] is not [EMAILXX_1]");
    expect(mask.restore("[EMAIL_1] [EMAILXX_2] [emailxx_1]")).toBe("[EMAIL_1] [EMAILXX_2] ada@x.com");
  });

  it("stays fast on long hostile text", () => {
    const start = performance.now();
    for (const part of ["a", "a@", "1", "1 ", "+(1", "a.", "TR33 ", "\\", "a@a.", "0532 "]) one(part.repeat(400_000 / part.length) + "!");
    expect(performance.now() - start).toBeLessThan(8_000);
  });
});

describe("a model request", () => {
  const messages: ChatMessage[] = [
    { role: "user", content: "Mail ada@x.com" },
    { role: "assistant", content: "", toolCalls: [{ id: "c", name: "send", argumentsJson: JSON.stringify({ to: ["ada@x.com"], "b@x.com": 1, phone: 905321234567, tel: "0532 123 45 67" }) }] },
    { role: "tool", toolCallId: "c", content: "{\"ok\":\"ada@x.com\"}" },
  ];

  it("OFF: the very same objects, also for any other value of the switch", () => {
    for (const value of ["", "false", "TRUE", "1"]) {
      vi.stubEnv("MODEL_TEXT_MASKING", value);
      const text = modelText("s", messages);
      expect(text.messages).toBe(messages);
      expect(text.system).toBe("s");
      const result = answer("[EMAIL_1]");
      expect(text.restore(result)).toBe(result);
    }
  });

  it("ON: nothing personal is left in it, the ids stay, and the caller's own messages do not change", () => {
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    const before = structuredClone(messages);
    const text = modelText("You work for b@x.com", messages);
    const sent = JSON.stringify([text.system, text.messages]);
    for (const value of ["ada@x.com", "b@x.com", "0532 123 45 67"]) expect(sent).not.toContain(value);
    expect(messages).toEqual(before);
    expect(text.messages[1]!.toolCalls![0]).toMatchObject({ id: "c", name: "send" });
    expect(JSON.parse(text.messages[1]!.toolCalls![0]!.argumentsJson)).toEqual({ to: ["[EMAIL_2]"], "[EMAIL_1]": 1, phone: "[PHONE_1]", tel: "[PHONE_2]" });
    const back = text.restore(answer("Sent to [EMAIL_2]", "{\"to\":\"[EMAIL_1]\",\"tel\":\"[PHONE_2]\"}"));
    expect(back.content).toBe("Sent to ada@x.com");
    expect(JSON.parse(back.toolCalls![0]!.argumentsJson)).toEqual({ to: "b@x.com", tel: "0532 123 45 67" });
  });

  it("ON without personal data: unchanged, no extra line for the model", () => {
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    const plain: ChatMessage[] = [{ role: "user", content: "hi" }];
    expect(modelText("s", plain)).toMatchObject({ system: "s" });
    expect(modelText("s", plain).messages).toBe(plain);
  });
});
