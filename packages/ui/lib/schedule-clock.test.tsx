/** OTO-04: the zone and the missed start of a schedule, on the real pages up to what they send. Not a browser (run-cost/harness.ts). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";
import { missedLast, zoneChoices, type ScheduleClock } from "./schedule-clock";

afterEach(() => vi.unstubAllGlobals());
const copy = messagesOf("en").app;
const CLOCK: ScheduleClock = { timeZone: "Asia/Tokyo", ownTimeZone: "Asia/Tokyo", serverTimeZone: "UTC", missedAt: "2027-01-02T00:00:00.000Z" };

async function page(scheduleClock?: ScheduleClock) {
  const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, trigger: "SCHEDULED", schedule: "0 9 * * *", runs: [], steps: [], ...(scheduleClock ? { scheduleClock } : {}) };
  const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE }, get: (call) => (call.path === `/pipelines/${PIPELINE}` ? pipeline : []) });
  await h.mount();
  const shown = h.text();
  await h.press(copy.pipelineDetail.edit);
  const zone = () => h.all((n) => n.type === "select")[0];
  const sent = async () => { await h.press(copy.pipelineDetail.save); return h.calls.find((c) => c.method === "PATCH")!.body; };
  return { h, shown, zone, sent };
}

describe("the settings of a schedule", () => {
  it("show the zone and the missed start at the hour the schedule names", async () => {
    const { shown, zone } = await page(CLOCK);
    expect(shown).toContain("Asia/Tokyo");
    expect(shown).toMatch(/Jan 2, 2027, 9:00\sAM was missed/);
    expect(zone()!.props.value).toBe("Asia/Tokyo");
  });
  it("send a new zone, null for the one of the server, and nothing when it stays", async () => {
    for (const [pick, body] of [["Europe/Berlin", { timeZone: "Europe/Berlin" }], ["", { timeZone: null }], ["Asia/Tokyo", {}]] as const) {
      const { h, zone, sent } = await page(CLOCK);
      await h.fire(zone()!, "onChange", { target: { value: pick } });
      expect(await sent()).toEqual({ name: "Weekly", enabled: true, schedule: "0 9 * * *", ...body });
    }
  });
  it("offer nothing where the server sends no clock", async () => {
    const { shown, zone, sent } = await page();
    expect(shown).not.toContain(copy.scheduleClock.zone);
    expect(zone()).toBeUndefined();
    expect(await sent()).not.toHaveProperty("timeZone");
  });
});

it("the choices hold the own, the stored and every known zone once", () => {
  const all = zoneChoices("Asia/Tokyo", "Europe/Istanbul");
  expect(all.slice(0, 3)).toEqual(["Europe/Istanbul", "Asia/Tokyo", "UTC"]);
  expect(all).toContain("America/New_York");
  expect(new Set(all).size).toBe(all.length);
});

it("the list marks a missed start until the schedule has started again", () => {
  expect(missedLast(CLOCK, null)).toBe(true);
  expect(missedLast(CLOCK, "2027-01-01T00:00:00Z")).toBe(true);
  expect(missedLast(CLOCK, "2027-01-03T00:00:00Z")).toBe(false);
  expect(missedLast({ ...CLOCK, missedAt: null }, null)).toBe(false);
  expect(missedLast(undefined, null)).toBe(false);
});
