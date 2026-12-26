import { describe, expect, it } from "vitest";
import {
  PLATFORM_SPEND_POLICY, PlatformSpendOff, WORST_CASE_FACTOR, assertNotPlatformRoute, capAllows, isMeteredRoute, listPrice,
  measureCall, platformRouteAllows, routeOf, samePricedModel, settledMicros, unusualCacheRead, validBound, worstCaseMicros,
} from "./route-policy";
import { MODEL_PRICES } from "../../lib/modelPricing";

describe("platform cap (founder spending policy 2026-12-20)", () => {
  it("is a frozen constant of 0 per month and per task", () => {
    expect(PLATFORM_SPEND_POLICY).toEqual({ version: "platform-spend.v1", monthlyCapMicros: 0n, taskCapMicros: 0n });
    expect(Object.isFrozen(PLATFORM_SPEND_POLICY)).toBe(true);
    expect(() => { (PLATFORM_SPEND_POLICY as { monthlyCapMicros: bigint }).monthlyCapMicros = 1n; }).toThrow();
  });

  it("0 means OFF, never unlimited", () => {
    for (const worst of [1n, 1_000n, 10n ** 18n]) {
      expect(capAllows(0n, 0n, worst)).toBe(false);
      expect(platformRouteAllows(worst)).toBe(false);
    }
    expect(platformRouteAllows(1n, 0n, 0n)).toBe(false);
  });

  it("has no null, negative or malformed escape", () => {
    expect(capAllows(-1n, 0n, 1n)).toBe(false);
    expect(capAllows(null as unknown as bigint, 0n, 1n)).toBe(false);
    expect(capAllows(undefined as unknown as bigint, 0n, 1n)).toBe(false);
    expect(capAllows(Number.POSITIVE_INFINITY as unknown as bigint, 0n, 1n)).toBe(false);
    expect(capAllows(10n, -5n, 1n)).toBe(false);
    expect(capAllows(10n, 0n, 0n)).toBe(false);
    // A positive cap still bounds the whole worst case.
    expect(capAllows(10n, 4n, 6n)).toBe(true);
    expect(capAllows(10n, 4n, 7n)).toBe(false);
  });

  it("classifies routes from server facts and fails closed to platform", () => {
    expect(routeOf("system", "ANTHROPIC")).toBe("platform");
    expect(routeOf("trial", "GROQ")).toBe("platform");
    expect(routeOf(undefined, "ANTHROPIC")).toBe("platform");
    expect(routeOf("anything", "OPENAI")).toBe("platform");
    expect(routeOf("byok-default", "ANTHROPIC")).toBe("tenant-key");
    // EKP-03 c: a member's own key is its own metered route, and never a local one.
    expect(routeOf("member-key", "ANTHROPIC")).toBe("member-key");
    expect(routeOf("member-key", "OLLAMA")).toBe("platform");
    expect(["tenant-key", "member-key", "platform", "subscription", "local", undefined]
      .map(r => isMeteredRoute(r as Parameters<typeof isMeteredRoute>[0]))).toEqual([true, true, false, false, false, false]);
    expect(routeOf("byok-fallback", "DEEPSEEK")).toBe("tenant-key");
    expect(routeOf("byok-default", "OLLAMA")).toBe("local");
    expect(routeOf("byok-default", "LMSTUDIO")).toBe("local");
    expect(routeOf("byok-default", "CUSTOM")).toBe("local");
    expect(routeOf("subscription", "ANTHROPIC")).toBe("subscription");
    expect(() => assertNotPlatformRoute("platform")).toThrow(PlatformSpendOff);
    expect(() => assertNotPlatformRoute("tenant-key")).not.toThrow();
  });
});

describe("worst-case pre-call price", () => {
  it("counts a picture on top of the text, and a request without one as before", () => {
    const text = { system: "s", messages: [{ role: "tool", content: "seen" }], maxOutputTokens: 100 };
    const plain = measureCall(text);
    expect(Object.keys(plain)).toEqual(["inputBytes", "messageCount", "maxOutputTokens"]);
    const shown = measureCall({ ...text, messages: [{ ...text.messages[0], image: { facts: { width: 1024, height: 768 } } }] });
    // Half as much again as the larger of 1024 * 768 / 750 and 38 * 29 blocks.
    expect(shown.imageTokens).toBe(1653);
    expect(worstCaseMicros("claude-sonnet-5-5", shown)! > worstCaseMicros("claude-sonnet-5-5", { ...shown, imageTokens: undefined })!).toBe(true);
    expect(validBound({ ...plain, imageTokens: -1 })).toBe(false);
    expect(worstCaseMicros("claude-sonnet-5-5", { ...plain, imageTokens: Number.NaN })).toBeNull();
  });
  const bound = { inputBytes: 10_000, messageCount: 2, maxOutputTokens: 1_000 };

  it("bounds input by bytes plus framing and output by max tokens at twice the list price", () => {
    // claude-sonnet-5-5: $2 / $10 per 1M → worst $4 / $20 per 1M.
    // input tokens ≤ 10000 + 2·64 + 1024 = 11152 → 11152·4 = 44608 µ$; output 1000·20 = 20000 µ$.
    expect(worstCaseMicros("claude-sonnet-5-5", bound)).toBe(64_608n);
    expect(WORST_CASE_FACTOR).toBe(2n);
  });

  it("uses the higher Haiku 5.5 tier", () => {
    // $0.50 / $2.50 ×2 → $1 / $5: 11152 + 5000.
    expect(worstCaseMicros("claude-haiku-5-5", bound)).toBe(16_152n);
  });

  it("rounds fractional micros up", () => {
    // gemini-1.5-flash $0.075 ×2 = $0.15 per 1M: one token costs 0.15 µ$ → 1 µ$.
    expect(worstCaseMicros("gemini-1.5-flash", { inputBytes: 0, messageCount: 0, maxOutputTokens: 1 })).toBeGreaterThan(0n);
  });

  it("accepts a dated snapshot of an exact entry, never a family prefix", () => {
    expect(listPrice("claude-sonnet-4-20250514")).toEqual(listPrice("claude-sonnet-4"));
    expect(listPrice("DeepSeek-Chat")).toEqual(listPrice("deepseek-chat"));
    // Other vendors' dated ids may be priced differently (gpt-4o-2024-05-13 is $5/$15, not gpt-4o's $2.5/$10).
    expect(listPrice("gpt-4o-2024-05-13")).toBeNull();
    expect(listPrice("gpt-4o-20240513")).toBeNull();
    expect(listPrice("o1-pro")).toBeNull();
    expect(listPrice("gpt-4o-mini-realtime")).toBeNull();
    expect(listPrice("claude-opus-9")).toBeNull();
    expect(worstCaseMicros("unknown-model", bound)).toBeNull();
    expect(worstCaseMicros("", bound)).toBeNull();
  });

  it("refuses a malformed bound", () => {
    expect(validBound({ inputBytes: -1, messageCount: 0, maxOutputTokens: 1 })).toBe(false);
    expect(validBound({ inputBytes: 1, messageCount: 0, maxOutputTokens: 0 })).toBe(false);
    expect(validBound({ inputBytes: 1.5, messageCount: 0, maxOutputTokens: 1 })).toBe(false);
    expect(worstCaseMicros("claude-sonnet-5-5", { inputBytes: 1, messageCount: 0 } as never)).toBeNull();
  });

  it("measures sizes only", () => {
    const measured = measureCall({ system: "ş", messages: [{ role: "user", content: "hi" }], maxOutputTokens: 50 });
    expect(Object.keys(measured).sort()).toEqual(["inputBytes", "maxOutputTokens", "messageCount"]);
    expect(measured.inputBytes).toBe(Buffer.byteLength(JSON.stringify(["ş", [{ role: "user", content: "hi" }], null])));
    expect(Object.isFrozen(measured)).toBe(true);
  });

  it("settles at the list price and reports unknown as null, never zero", () => {
    // deepseek-chat $0.27 / $1.1: 1000 in → 270 µ$, 100 out → 110 µ$.
    expect(settledMicros("deepseek-chat", 1000, 100)).toBe(380n);
    expect(settledMicros("unknown-model", 1000, 100)).toBeNull();
    expect(settledMicros("deepseek-chat", -1, 0)).toBeNull();
    expect(settledMicros("deepseek-chat", 0, 0)).toBe(0n);
    // Haiku 5.5 above 100K prompt tokens settles at the higher tier ($0.50 / $2.50).
    expect(settledMicros("claude-haiku-5-5", 100_000, 0)).toBe(10_000n);
    expect(settledMicros("claude-haiku-5-5", 150_000, 1_000)).toBe(75_000n + 2_500n);
  });
});

describe("answered model identity after send (MAL-01 gap 9)", () => {
  it("accepts the identical id and an Anthropic dated snapshot of the requested alias", () => {
    expect(samePricedModel("deepseek-chat", "deepseek-chat")).toBe(true);
    expect(samePricedModel("claude-haiku-5-5", "claude-haiku-5-5-20261001")).toBe(true);
    expect(samePricedModel("claude-sonnet-5-5", "claude-sonnet-5-5-20261115")).toBe(true);
  });
  it("refuses siblings, other families, unpriced or undated suffixes and non-strings", () => {
    // Same price but a different model: not a snapshot.
    expect(samePricedModel("claude-sonnet-5", "claude-sonnet-5-5")).toBe(false);
    expect(samePricedModel("gpt-4o", "gpt-4o-mini")).toBe(false);
    // Another vendor's dated id is unpriced in our table: fail closed (gpt-4o-2024-05-13 is dearer than gpt-4o).
    expect(samePricedModel("gpt-4o", "gpt-4o-2024-05-13")).toBe(false);
    expect(samePricedModel("gpt-4o", "gpt-4o-2024-08-06")).toBe(false);
    // The one snapshot with its own entry.
    expect(samePricedModel("gpt-4o-mini", "gpt-4o-mini-2024-07-18")).toBe(true);
    expect(samePricedModel("claude-haiku-5-5", "claude-haiku-5-5-latest")).toBe(false);
    expect(samePricedModel("claude-haiku-5-5", "claude-haiku-5-5-2026100")).toBe(false);
    expect(samePricedModel("synthetic", "synthetic-20261001")).toBe(false);
    expect(samePricedModel("claude-haiku-5-5", "claude-sonnet-5-5-20261001")).toBe(false);
    expect(samePricedModel("claude-haiku-5-5", undefined as unknown as string)).toBe(false);
  });
});

describe("the written and the read part of a prompt (provider pages, 2026-12-26)", () => {
  const cache = (cacheWriteTokens: number, cacheReadTokens: number) => ({ cacheWriteTokens, cacheReadTokens });

  it("settles a write above and a read below the input price, each inside the counted input", () => {
    // gpt-6-sol $2 / $10: 1000 plain at 2, 7000 written at 2.5, 4000 read at 0.2, 100 out at 10.
    expect(settledMicros("gpt-6-sol", 12_000, 100, cache(7_000, 4_000))).toBe(2_000n + 17_500n + 800n + 1_000n);
    expect(settledMicros("openai/gpt-6-sol", 12_000, 100, cache(7_000, 4_000))).toBe(21_300n);
    // gpt-6-luna $0.10: written 0.125, read 0.01.
    expect(settledMicros("gpt-6-luna", 12_000, 0, cache(8_000, 4_000))).toBe(1_000n + 40n);
    // DeepSeek (peak hour) and Mistral name a price for reads only: a written part stays at the input price.
    expect(settledMicros("deepseek-flash", 100_000, 0, cache(0, 100_000))).toBe(600n);
    expect(settledMicros("deepseek-v4-pro", 100_000, 0, cache(0, 100_000))).toBe(4_400n);
    expect(settledMicros("mistral-large-4-0", 100_000, 0, cache(0, 100_000))).toBe(7_000n);
    expect(settledMicros("mistral-large-4-0", 100_000, 0, cache(100_000, 0))).toBe(70_000n);
  });

  it("uses the long prompt's own rates for the whole call, and counts the threshold with both parts", () => {
    // Above 272,000: input 4, written 5, read 0.4, output 15.
    expect(settledMicros("gpt-6-sol", 272_000, 0, cache(272_000, 0))).toBe(680_000n);
    expect(settledMicros("gpt-6-sol", 272_001, 0, cache(272_001, 0))).toBe(1_360_005n);
    expect(settledMicros("gpt-6-sol", 300_000, 1_000, cache(100_000, 150_000))).toBe(200_000n + 500_000n + 60_000n + 15_000n);
    expect(settledMicros("gpt-6-luna", 300_000, 0, cache(100_000, 200_000))).toBe(25_000n + 4_000n);
  });

  it("settles as before when nothing is reported or no other price is listed", () => {
    for (const [model, input, output] of [["gpt-6-sol", 300_000, 7], ["deepseek-chat", 1_000, 100], ["claude-haiku-5-5", 150_000, 1_000]] as const) {
      expect(settledMicros(model, input, output, {})).toBe(settledMicros(model, input, output));
      expect(settledMicros(model, input, output, cache(0, 0))).toBe(settledMicros(model, input, output));
    }
    expect(settledMicros("gpt-4o", 1_000, 0, cache(400, 600))).toBe(settledMicros("gpt-4o", 1_000, 0));
    expect(settledMicros("claude-sonnet-5-5", 1_000, 0, cache(400, 600))).toBe(settledMicros("claude-sonnet-5-5", 1_000, 0));
  });

  it("refuses parts that are no counts or more than the input", () => {
    for (const bad of [cache(-1, 0), cache(0, 1.5), cache(600, 401), cache(Number.NaN, 0)]) expect(settledMicros("gpt-6-sol", 1_000, 0, bad)).toBeNull();
  });

  it("holds the dearest case: a call never settles above what was held", () => {
    // A bound over the threshold holds the long prompt's write price ($5), one below it twice the base price ($4).
    const bytes = (inputTokens: number) => ({ inputBytes: inputTokens - 1024, messageCount: 0, maxOutputTokens: 1 });
    expect(worstCaseMicros("gpt-6-sol", bytes(272_000))).toBe(1_088_000n + 20n);
    expect(worstCaseMicros("gpt-6-sol", bytes(272_001))).toBe(1_360_005n + 20n);
    expect(worstCaseMicros("claude-haiku-5-5", bytes(272_001))).toBe(272_001n + 5n);
    for (const model of Object.keys(MODEL_PRICES)) for (const input of [1_025, 1_031, 100_001, 272_000, 272_001, 272_003, 922_000]) {
      const held = worstCaseMicros(model, { ...bytes(input), maxOutputTokens: 333 });
      if (held === null) continue;
      for (const [w, r] of [[0, 0], [input, 0], [0, input], [input - 7, 7], [1, 1], [3, input - 4]] as const) {
        expect(settledMicros(model, input, 333, cache(w, r))! <= held, `${model} ${input} ${w}/${r}`).toBe(true);
      }
    }
  });
});

describe("an unusual share of the prompt read from the cache", () => {
  const unusual = (input: number, read: number, model = "gpt-6-sol", write = 0) =>
    unusualCacheRead(model, input, 100, { cacheReadTokens: read, cacheWriteTokens: write }) !== null;

  it("marks a prompt read whole or but for fewer than 8 tokens, from 1,024 tokens on, and names the price without the parts", () => {
    expect(unusualCacheRead("gpt-6-sol", 100_000, 100, { cacheReadTokens: 100_000 })).toBe(settledMicros("gpt-6-sol", 100_000, 100));
    expect([unusual(1_024, 1_024), unusual(1_023, 1_023), unusual(100_000, 99_993), unusual(100_000, 99_992)]).toEqual([true, false, true, false]);
    // A written part was not read.
    expect(unusual(100_000, 99_000, "gpt-6-sol", 1_000)).toBe(false);
  });

  it("marks nothing without a read part, a lower price or a price at all", () => {
    expect(unusualCacheRead("gpt-6-sol", 100_000, 100, {})).toBeNull();
    expect(unusual(100_000, 100_000, "claude-haiku-5-5")).toBe(false);
    expect(unusual(100_000, 100_000, "no-such-model")).toBe(false);
  });

  // A provider reads whole blocks (128 tokens, others 64) of what the last request sent. `added`: last answer plus new message.
  const chat = (turns: number, system: number, added: (turn: number) => number, block: number) => {
    let sent = 0, marked = 0, above99 = 0, above999 = 0;
    for (let turn = 0, input = system; turn < turns; input += added(turn), turn++) {
      const read = Math.floor(sent / block) * block;
      if (unusual(input, read)) marked++;
      if (read / input >= 0.99) above99++;
      if (read / input >= 0.999) above999++;
      sent = input;
    }
    return { marked, above99, above999, last: sent };
  };

  it("leaves long chats alone, where a share alone would mark them all the time", () => {
    for (const block of [64, 128]) {
      const talk = chat(400, 6_000, t => 300 + (t * 613) % 1_600, block);
      expect(talk).toMatchObject({ marked: 0 });
      expect(talk.last).toBeGreaterThan(400_000);
      expect(talk.above99).toBeGreaterThan(250);
      const steps = chat(3_000, 12_000, t => 40 + (t * 37) % 121, block);
      expect(steps).toMatchObject({ marked: 0 });
      expect(steps.last).toBeGreaterThan(300_000);
      expect(steps.above99).toBeGreaterThan(2_500);
      expect(steps.above999).toBeGreaterThan(500);
    }
  });

  it("marks the very same prompt sent again only where its end falls on a block", () => {
    const again = (block: number) => Array.from({ length: 1_280 }, (_, i) => 50_000 + i).filter(n => unusual(n, Math.floor(n / block) * block)).length / 1_280;
    expect([again(128), again(64)]).toEqual([8 / 128, 8 / 64]);
  });
});
