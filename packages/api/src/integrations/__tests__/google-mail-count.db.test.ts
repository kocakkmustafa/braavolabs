/** The daily number of account mails against a real Redis: the count is a script there. Google is made up; no request leaves. */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const url = process.env.TEST_REDIS_URL;
const HOUR = 60 * 60 * 1000;
const held = vi.hoisted(() => ({ redis: undefined as unknown }));
vi.mock("../../config/env", () => ({ env: { NODE_ENV: "production", OFFLINE_MODE: false, JWT_SECRET: globalThis.crypto.randomUUID() } }));
vi.mock("../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../lib/redis", () => ({ get redis() { return held.redis; } }));

import { sendAccountEmail } from "../account-mail";

(url ? describe : describe.skip)("the daily number on a real Redis", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const start = Date.parse("2026-01-01T00:00:00Z");
  let first: Redis;
  let second: Redis;
  let prefix: string;
  let sent = 0;

  // Two connections, as two processes have them. Every test has its own names in the shared database.
  beforeAll(() => { first = new Redis(url!); second = new Redis(url!); });
  afterAll(async () => { await Promise.all([first.quit(), second.quit()]); });
  beforeEach(() => {
    prefix = `test:${randomUUID()}:`;
    let turn = 0;
    held.redis = {
      eval: (script: string, n: number, day: string, address: string, ...rest: Array<string | number>) =>
        (turn++ % 2 ? second : first).eval(script, n, prefix + day, prefix + address, ...rest),
      zrem: (key: string, id: string) => first.zrem(prefix + key, id),
    };
    sent = 0;
    vi.stubGlobal("fetch", vi.fn(async (to: string) => {
      if (to.includes("oauth2")) return Response.json({ access_token: randomUUID(), expires_in: 3599 });
      sent++;
      return Response.json({ id: "g-1" });
    }));
    vi.stubEnv("ACCOUNT_MAIL_PROVIDER", "google");
    vi.stubEnv("ACCOUNT_MAIL_GOOGLE_KEY", Buffer.from(JSON.stringify({
      type: "service_account", client_email: "mailer@synthetic-project.iam.gserviceaccount.com", private_key_id: "kid-1", private_key: pem,
    })).toString("base64"));
    vi.stubEnv("ACCOUNT_MAIL_GOOGLE_USER", "mailbox@sender.example.test");
    vi.stubEnv("ACCOUNT_MAIL_GOOGLE_FROM", "noreply@sender.example.test");
    vi.stubEnv("ACCOUNT_MAIL_DAILY_CAP", "");
    vi.useFakeTimers({ toFake: ["Date"], now: start });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const names = await first.keys(`${prefix}*`);
    if (names.length) await first.del(...names);
  });

  const ask = (to: string, kind: "reset" | "welcome" | "second-step" | "connect" = "reset") =>
    sendAccountEmail(kind, { to, subject: "S", body: "B" }).then(() => "sent", (err: { reason?: string }) => err.reason);

  it("seventeen people asked for all day long: everybody still gets one, and nobody waits longer than four hours", async () => {
    const people = Array.from({ length: 17 }, (_, i) => `person-${i}@example.test`);
    const last = new Map<string, number>();
    let longest = 0;
    for (let minutes = 0; minutes < 48 * 60; minutes += 30) {
      const now = start + minutes * 60_000;
      vi.setSystemTime(now);
      for (const to of people) {
        if (await ask(to) !== "sent") continue;
        longest = Math.max(longest, now - (last.get(to) ?? now));
        last.set(to, now);
      }
      if (minutes % (6 * 60) === 0) expect(await ask(`new-${minutes}@example.test`)).toBe("sent");
    }
    expect(longest).toBe(4 * HOUR);
    for (const at of last.values()) expect(start + 48 * HOUR - at).toBeLessThanOrEqual(4 * HOUR);
    expect(await ask("signed-in@example.test", "second-step")).toBe("sent");
  });

  it("one person asked for all day long gets at most seven in 24 hours and never waits longer than four hours", async () => {
    const at: number[] = [];
    for (let minutes = 0; minutes < 48 * 60; minutes += 10) {
      vi.setSystemTime(start + minutes * 60_000);
      if (await ask("person@example.test") === "sent") at.push(minutes / 60);
    }
    expect(at.slice(0, 5)).toEqual([0, 1 / 6, 4 + 1 / 6, 8 + 1 / 6, 12 + 1 / 6]);
    for (const [i, hour] of at.entries()) {
      if (i > 1) expect(hour - at[i - 1]!).toBeCloseTo(4, 5);
      expect(at.filter(other => other >= hour && other < hour + 24).length).toBeLessThanOrEqual(7);
    }
    expect(await ask("other@example.test")).toBe("sent");
  });

  it("repeats stop at 70 % of the day, a first request at 85 %", async () => {
    for (let i = 0; i < 70; i++) for (let n = 0; n < 2; n++) expect(await ask(`many-${i}@example.test`)).toBe("sent");
    vi.setSystemTime(start + 4 * HOUR);
    expect(await ask("many-0@example.test")).toBe("daily_cap");
    for (let i = 0; i < 30; i++) expect(await ask(`first-${i}@example.test`)).toBe("sent");
    expect(await ask("late@example.test")).toBe("daily_cap");
    expect(await ask("late@example.test", "second-step")).toBe("sent");
    vi.setSystemTime(start + 24 * HOUR + 1);
    expect(await ask("late@example.test")).toBe("sent");
  });

  it("computer codes take 30 % of the day at most, whoever asks, and the rest stays for the other mails", async () => {
    for (let i = 0; i < 60; i++) expect(await ask(`computer-${i % 7}@example.test`, "connect")).toBe("sent");
    expect(await ask("computer-0@example.test", "connect")).toBe("daily_cap");
    expect(await ask("new@example.test", "connect")).toBe("daily_cap");
    // Sign-ups up to 60 % and resets up to 85 % as before.
    for (let i = 0; i < 60; i++) expect(await ask(`welcome-${i}@example.test`, "welcome")).toBe("sent");
    expect(await ask("late@example.test", "welcome")).toBe("daily_cap");
    for (let i = 0; i < 50; i++) expect(await ask(`reset-${i}@example.test`)).toBe("sent");
    expect(await ask("late@example.test")).toBe("daily_cap");
    expect(await ask("late@example.test", "second-step")).toBe("sent");
    expect(sent).toBe(171);
    vi.setSystemTime(start + 24 * HOUR + 1);
    expect(await ask("new@example.test", "connect")).toBe("sent");
  });

  it("a day full of sign-ups and resets still has codes", async () => {
    for (let i = 0; i < 120; i++) expect(await ask(`welcome-${i}@example.test`, "welcome")).toBe("sent");
    for (let i = 0; i < 50; i++) expect(await ask(`reset-${i}@example.test`)).toBe("sent");
    expect(await ask("late@example.test")).toBe("daily_cap");
    for (let i = 0; i < 12; i++) expect(await ask("computer@example.test", "connect")).toBe("sent");
  });

  it("two workers in the same moment send no more than the rule allows", async () => {
    // All twelve wait at the counter and then ask it together. (They come one by one: of module imports in the same
    // moment, vitest answers only the first with the made-up one.)
    const { eval: claim } = held.redis as Redis;
    let waiting = 0;
    let open = () => {};
    const gate = new Promise<void>(resolve => { open = resolve; });
    held.redis = { eval: async (...args: Parameters<Redis["eval"]>) => { waiting++; await gate; return claim(...args); } };
    const asked: Array<ReturnType<typeof ask>> = [];
    for (let i = 1; i <= 12; i++) {
      asked.push(ask("person@example.test"));
      await vi.waitFor(() => expect(waiting).toBe(i));
    }
    open();
    const answers = await Promise.all(asked);
    expect(answers.filter(answer => answer === "sent")).toHaveLength(2);
    expect(answers.filter(answer => answer === "address_cap")).toHaveLength(10);
    expect(sent).toBe(2);
  });

  it("without Redis nothing is sent", async () => {
    const away = new Redis({ host: "127.0.0.1", port: 1, lazyConnect: true, retryStrategy: () => null });
    away.on("error", () => undefined);
    held.redis = away;
    expect(await ask("person@example.test")).toBe("cap_unknown");
    expect(sent).toBe(0);
    away.disconnect();
  });
});
