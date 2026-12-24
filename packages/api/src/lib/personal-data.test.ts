import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionResult, ChatMessage } from "../services/ai-client";
import { hasPersonalData, personalDataMask } from "./personal-data";
import { modelText } from "./model-text";

const one = (text: string) => personalDataMask([text]).mask(text);
const answer = (content: string, argumentsJson?: string): ChatCompletionResult => ({
  content, inputTokens: 1, outputTokens: 1, model: "m", provider: "CUSTOM", ...(argumentsJson ? { toolCalls: [{ id: "1", name: "t", argumentsJson }] } : {}),
});
afterEach(() => vi.unstubAllEnvs());

/** Every value the text gives up, in its order: a mark with a cut value would send a model's letter to somebody else. */
function valuesOf(text: string): string[] {
  const mask = personalDataMask([text]);
  const masked = mask.mask(text);
  expect(mask.restore(masked)).toBe(text);
  return [...masked.matchAll(/\[(?:EMAIL|PHONE|IBAN|CARD|ID)_\w+\]/g)].map((m) => mask.restore(m[0]));
}

describe("what is found", () => {
  it.each<[string, string[]]>([
    ["Write to ada.l+x@mail.example.co.uk.", ["ada.l+x@mail.example.co.uk"]],
    ["<şule@örnek.com>;b@x.io,_c_d@x.io _e@x.io_ şule@x.com ada@x.xn--p1ai", ["şule@örnek.com", "b@x.io", "_c_d@x.io", "e@x.io", "şule@x.com", "ada@x.xn--p1ai"]],
    ["ada@x.com'a yaz, mailto:b@x.io?x=1, name=c@x.io", ["ada@x.com", "b@x.io", "c@x.io"]],
    ["+90 532 123 45 67, 0532 123 45 67 or 05321234567", ["+90 532 123 45 67", "0532 123 45 67", "05321234567"]],
    ["+90 532 123 45 67 10:00", ["+90 532 123 45 67"]],
    ["0532 123 45 67 2 adet", ["0532 123 45 67"]],
    ["2026-02-01 05321234567, 2026-12-01 0532 123 45 67", ["05321234567", "0532 123 45 67"]],
    ["+90 532 123 45 67 532 987 65 43", ["+90 532 123 45 67", "532 987 65 43"]],
    ["+90 532 123 45 67den, +44 20 7946 0958x12, +44 (0)20 7946 0958", ["+90 532 123 45 67", "+44 20 7946 0958", "+44 (0)20 7946 0958"]],
    ["(0532) 123 45 67 / 532 123 45 67", ["(0532) 123 45 67", "532 123 45 67"]],
    ["05321234567 05329876543", ["05321234567", "05329876543"]],
    ["(415) 555-2671, 415-555-2671, +1 (415) 555-2671 2", ["(415) 555-2671", "415-555-2671", "+1 (415) 555-2671"]],
    ["020 7946 0958; 06 12 34 56 78; 07911 123456; +49 30 1234567; +4915112345678", ["020 7946 0958", "06 12 34 56 78", "07911 123456", "+49 30 1234567", "+4915112345678"]],
    ["IBAN TR33 0006 1005 1978 6457 8413 26 AND DE89370400440532013000.", ["TR33 0006 1005 1978 6457 8413 26", "DE89370400440532013000"]],
    ["card 4111 1111 1111 1111 123 12/27, 5500005555555559, 3782-822463-10005, 3056 930902 5904", ["4111 1111 1111 1111", "5500005555555559", "3782-822463-10005", "3056 930902 5904"]],
    ["TC 10000000146.", ["10000000146"]],
  ])("%s", (text, values) => {
    expect(valuesOf(text)).toEqual(values);
    expect(hasPersonalData(text)).toBe(true);
  });

  it.each([
    "Revenue 5368709120 of 1234567890 on 01.02.2024 15:30, 2026-12-24 10:00, 01-02-2024",
    "2026-01-05 2026-01-12, 2026-01-24 103000, icon@2x.png, git@github.com:a/b",
    "3.14159265358979, 0.5321234567, 12 345 678 901, v1.2.3, 192.168.10.200, 1700000000000",
    "9f8b7c6d-1234-4234-8234-0532abcdef12, 4111111111111112, 12345678901, TR34 0006 1005 1978 6457 8413 26",
    "@ada, name@host, a @ b.com, order 20241224001",
  ])("not a value of a person: %s", (text) => {
    expect(one(text)).toBe(text);
    expect(hasPersonalData(text)).toBe(false);
  });

  it.each([
    "o'brien@x.com", "ada&amp;bob@x.com", "ada&bob@x.com", "%20ada@x.com", "a".repeat(70) + "@x.com", "ada@x.com1", "ada@x.com-1",
    "+49 30 1234 5678", "+49 30 123456 10", "+49 532 123 45 67", "49 532 123 45 67", "+90 532 123",
  ])("no mark for a value whose begin or end is unclear: %s", (text) => expect(one(text)).toBe(text));

  it("in JSON text, also in JSON inside JSON, an escape is never part of the value", () => {
    let text = "to:\nada@x.com\t05321234567\r+905321234567\n0532 123 45 67\n+90 532 123 45 67\nTR330006100519786457841326 é05321234568 \u0001b@x.io";
    const values = ["ada@x.com", "05321234567", "+905321234567", "0532 123 45 67", "+90 532 123 45 67", "TR330006100519786457841326", "b@x.io"];
    for (let depth = 0; depth < 4; depth++) {
      expect(valuesOf(text)).toEqual(values);
      text = JSON.stringify({ text });
    }
    expect(valuesOf(String.raw`CORP\ada@x.com CORP\bob@x.com`)).toEqual(["ada@x.com", "bob@x.com"]);
  });

  it("a mark that already stands in the text keeps its own meaning, and an unknown one stays", () => {
    const text = "[EMAIL_1] [email_7] is not ada@x.com";
    const mask = personalDataMask([text]);
    const masked = mask.mask(text);
    const mark = /\[EMAIL_[0-9a-f]{8}_1\]/.exec(masked)![0];
    expect(masked).toBe(`[EMAIL_1] [email_7] is not ${mark}`);
    expect(mask.restore(`[EMAIL_1] [EMAIL_2] ${mark} ${mark.toLowerCase()}`)).toBe("[EMAIL_1] [EMAIL_2] ada@x.com ada@x.com");
    expect(personalDataMask([text]).mask(text)).toBe(masked);
  });

  it("long hostile text stays small, and twice the text takes about twice the time", () => {
    const run = (part: string, size: number) => {
      const text = part.repeat(size / part.length) + "!";
      const start = performance.now();
      expect(one(text).length).toBeLessThan(size * 5);
      return performance.now() - start;
    };
    for (const part of ["a", "a@", "1", "1 ", "+(1", "+1 ", "a.", "TR33 ", "\\", "a@a.", "a@a.co ", "0532 ", "_", "'", "[EMAIL_1]"]) {
      run(part, 100_000);
      expect(run(part, 800_000), part).toBeLessThan(200 + 16 * run(part, 200_000));
      expect(run(part, 800_000), part).toBeLessThan(5_000);
    }
  }, 60_000);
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

  it("ON: what is not personal in earlier arguments stays character for character", () => {
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    const args = '{ "id":12345678901234567890, "n": 1.50,"to":"\\nada@x.com","q":"\\"" }';
    const sent = modelText("s", [{ role: "assistant", content: "", toolCalls: [{ id: "c", name: "t", argumentsJson: args }] }]);
    expect(sent.messages[0]!.toolCalls![0]!.argumentsJson).toBe('{ "id":12345678901234567890, "n": 1.50,"to":"\\n[EMAIL_1]","q":"\\"" }');
    expect(sent.system).toContain("such as [EMAIL_1]");
  });

  it("ON without personal data: unchanged, no extra line for the model", () => {
    vi.stubEnv("MODEL_TEXT_MASKING", "true");
    const plain: ChatMessage[] = [{ role: "user", content: "hi" }];
    expect(modelText("s", plain)).toMatchObject({ system: "s" });
    expect(modelText("s", plain).messages).toBe(plain);
  });
});
