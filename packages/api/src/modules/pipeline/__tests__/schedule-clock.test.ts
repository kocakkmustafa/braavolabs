// OTO-04: the zone of a schedule and the newest start it missed.
import { defaultRepeatStrategy } from "bullmq";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "UTC" } }));
vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { clockFields, knownTimeZone, lastStart, zoneOf, zoneToStore } from "../schedule-clock";
import { publicPipeline } from "../public-pipeline";
import { definitionOf } from "../schedule-session";

const on = () => vi.stubEnv("SCHEDULE_TIME_ZONES", "true");
afterEach(() => vi.unstubAllEnvs());
const next = (from: number, pattern: string, tz: string) => defaultRepeatStrategy(from, { pattern, tz }) as number;
const iso = (ms: number) => new Date(ms).toISOString();

describe("the zone", () => {
  it.each(["Europe/Istanbul", "America/Argentina/Buenos_Aires", "Asia/Kathmandu", "Etc/GMT+3", "UTC"])("knows %s", name => {
    expect(knownTimeZone(name)).toBe(true);
  });
  it.each(["", "+03:00", "Mars/Olympus_Mons", "Europe/Istanbul ", "../etc", "local", "system", "x".repeat(65)])("refuses %j", name => {
    expect(knownTimeZone(name)).toBe(false);
  });
  it("is the schedule's own, else the one of the server", () => {
    expect(zoneOf({ scheduleTimeZone: "Asia/Tokyo" })).toBe("Asia/Tokyo");
    expect(zoneOf({ scheduleTimeZone: null })).toBe("UTC");
  });
  it("stores nothing unless a request names one, and refuses what cannot be kept", () => {
    expect(zoneToStore(undefined, "MANUAL")).toEqual({});
    expect(() => zoneToStore("Asia/Tokyo", "SCHEDULED")).toThrow(expect.objectContaining({ statusCode: 400, code: "schedule_time_zone_off" }));
    on();
    expect(zoneToStore("Asia/Tokyo", "SCHEDULED")).toEqual({ scheduleTimeZone: "Asia/Tokyo" });
    expect(zoneToStore(null, "SCHEDULED")).toEqual({ scheduleTimeZone: null });
    expect(() => zoneToStore("Asia/Tokyo", "MANUAL")).toThrow(expect.objectContaining({ code: "schedule_time_zone_unscheduled" }));
    expect(() => zoneToStore("+03:00", "SCHEDULED")).toThrow(expect.objectContaining({ code: "schedule_time_zone_unknown" }));
  });
  it("keeps what an owner agreed to before there were zones, and a zone changes it", () => {
    const row = { schedule: "0 9 * * *", steps: [{ name: "a" }] };
    expect(definitionOf({ ...row, scheduleTimeZone: null })).toBe(definitionOf(row));
    expect(definitionOf({ ...row, scheduleTimeZone: "Asia/Tokyo" })).not.toBe(definitionOf(row));
  });
});

describe("the answers", () => {
  const row = { id: "p", trigger: "SCHEDULED", scheduleTimeZone: "Asia/Tokyo", scheduleMissedAt: new Date("2027-01-01T00:00:00Z") };
  it("name the clock only with the switch on and for a schedule, and never the columns", () => {
    expect(clockFields(row)).toEqual({});
    expect(publicPipeline(row)).toEqual({ id: "p", trigger: "SCHEDULED" });
    on();
    expect(clockFields(row)).toEqual({ scheduleClock: { timeZone: "Asia/Tokyo", ownTimeZone: "Asia/Tokyo", serverTimeZone: "UTC", missedAt: "2027-01-01T00:00:00.000Z" } });
    expect(clockFields({ trigger: "SCHEDULED" })).toEqual({ scheduleClock: { timeZone: "UTC", ownTimeZone: null, serverTimeZone: "UTC", missedAt: null } });
    expect(clockFields({ ...row, trigger: "MANUAL" })).toEqual({});
  });
});

describe("the newest missed start", () => {
  it("is the same hour of each zone, over a change of the clocks too", () => {
    // Berlin goes to summer time on 2027-03-28, New York already did on 2027-03-14.
    const until = Date.parse("2027-03-29T20:00:00Z");
    const first = (tz: string) => next(Date.parse("2027-03-26T00:00:00Z"), "0 9 * * *", tz);
    expect(iso(first("Europe/Berlin"))).toBe("2027-03-26T08:00:00.000Z");
    expect(iso(lastStart(first("Europe/Berlin"), until, "0 9 * * *", "Europe/Berlin"))).toBe("2027-03-29T07:00:00.000Z");
    expect(iso(lastStart(first("America/New_York"), until, "0 9 * * *", "America/New_York"))).toBe("2027-03-29T13:00:00.000Z");
  });
  it("counts a start at the very moment, and the first when it is the only one", () => {
    const first = Date.parse("2027-01-01T09:00:00Z");
    expect(lastStart(first, first, "0 9 * * *", "UTC")).toBe(first);
    expect(iso(lastStart(first, Date.parse("2027-01-02T09:00:00Z"), "0 9 * * *", "UTC"))).toBe("2027-01-02T09:00:00.000Z");
    expect(iso(lastStart(first, Date.parse("2027-01-02T08:59:59.999Z"), "0 9 * * *", "UTC"))).toBe("2027-01-01T09:00:00.000Z");
  });
  it("keeps the first when the pattern or the zone cannot be read", () => {
    expect(lastStart(1000, 9e9, "0 9 * * *", "Mars/Olympus_Mons")).toBe(1000);
  });
  it("is what walking every start finds (fixed seed)", () => {
    let seed = 42;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    const patterns = ["*/40 * * * *", "30 2 * * *", "0 9 * * 1-5", "15,45 */3 * * *", "0 0 1 * *", "0 30 1 * * 0"];
    const zones = ["UTC", "Europe/Berlin", "America/New_York", "Australia/Lord_Howe", "Asia/Kathmandu"];
    for (let round = 0; round < 40; round++) {
      const pattern = patterns[pick(patterns.length)]!, tz = zones[pick(zones.length)]!;
      const first = next(Date.parse("2027-03-01T00:00:00Z") + pick(40 * 86400) * 1000, pattern, tz);
      const until = first + pick(3 * 86400) * 1000;
      let walked = first;
      for (let at = next(walked, pattern, tz); at <= until; at = next(walked, pattern, tz)) walked = at;
      expect(iso(lastStart(first, until, pattern, tz)), `${pattern} ${tz} ${iso(first)} ${iso(until)}`).toBe(iso(walked));
    }
  });
});
