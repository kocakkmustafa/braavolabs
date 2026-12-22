import { describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ SCHEDULER_TZ: "Europe/Berlin" }));
vi.mock("../../../config/env", () => ({ env }));
import { defaultRepeatStrategy } from "bullmq";
import { DIGEST_MIN_GAP_MS } from "../digest-limit";
import { assertDigestSchedule, digestScheduleAllowed } from "../digest-schedule";

const from = Date.parse("2026-12-22T00:00:00Z");

describe("digest schedule written by a customer", () => {
  it("allows one time of day, on any choice of days", () => {
    for (const s of ["0 8 * * *", "30 2 * * *", "0 8 * * 1-5", "0 8 * * 1", "0 8 1 * *", "0 0 8 * * *", "0 8 29 2 *", "0,0 8-8 * * *"]) {
      expect(digestScheduleAllowed(s, from), s).toBe(true);
    }
  });
  it("refuses anything that fires sooner, including rare days", () => {
    for (const s of ["* * * * *", "0 * * * *", "0 */12 * * *", "0 8,20 * * *", "0,30 8 * * *", "0 8,9 * * 1", "0 8,9 1 1 *", "0 8,9 29 2 *", "*/10 0 8 * * *", "0 0,23 * * *", "0 0,23 * * 1", "0/30 8 * * *", "0 8/6 * * *"]) {
      expect(digestScheduleAllowed(s, from), s).toBe(false);
    }
  });
  it("keeps an allowed daily schedule 22 h apart over both daylight-saving shifts in the scheduler itself", () => {
    for (const shift of ["2027-03-26T12:00:00Z", "2027-10-29T12:00:00Z"]) {
      for (const pattern of ["30 2 * * *", "0 8 * * *"]) {
        let at = Date.parse(shift);
        for (let i = 0; i < 4; i++) {
          const next = defaultRepeatStrategy(at, { pattern, tz: env.SCHEDULER_TZ })!;
          if (i > 0) expect(next - at).toBeGreaterThanOrEqual(DIGEST_MIN_GAP_MS);
          at = next;
        }
      }
    }
  });
  it("refuses a missing, malformed or never-firing schedule", () => {
    for (const s of [null, undefined, "", "hourly", "0 8 * *", "0 8 31 2 *"]) expect(digestScheduleAllowed(s, from), String(s)).toBe(false);
  });
  it("only binds scheduled digest pipelines, a malformed marker included", () => {
    const often = { trigger: "SCHEDULED", schedule: "0 * * * *" };
    expect(() => assertDigestSchedule({ ...often, config: {} })).not.toThrow();
    expect(() => assertDigestSchedule({ ...often, trigger: "WEBHOOK", config: { digest: true } })).not.toThrow();
    expect(() => assertDigestSchedule({ trigger: "SCHEDULED", schedule: "0 8 * * *", config: { digest: true } })).not.toThrow();
    for (const digest of [true, { maxCostUsd: 1 }, "hourly"]) {
      expect(() => assertDigestSchedule({ ...often, config: { digest } })).toThrow(/at most once a day/);
    }
  });
});
