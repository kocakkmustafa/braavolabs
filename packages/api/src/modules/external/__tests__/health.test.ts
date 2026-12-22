/**
 * OTO-01 — external automation health (pure parts, no DB, no provider).
 * The poll (query) time is never success evidence; unknown cost is never zero.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ tenantTx: async () => { throw new Error("no db"); } }));

import {
  buildHealth,
  lateThreshold,
  observed,
  FUTURE_SKEW_MS,
  runCost,
  summarizeCost,
  DEFAULT_LATE_AFTER_SEC,
  MIN_LATE_AFTER_SEC,
  MAX_LATE_AFTER_SEC,
  type ConnectionForHealth,
} from "../health";
import { normalizeGenericRecord } from "../adapters/generic";

const now = new Date("2026-12-21T12:00:00Z");
const conn = (over: Partial<ConnectionForHealth> = {}): ConnectionForHealth => ({
  id: "c1",
  tenantId: "t1",
  platform: "MAKE",
  enabled: true,
  status: "ACTIVE",
  pollIntervalSec: 60,
  lastPolledAt: new Date(now.getTime() - 10_000),
  lastError: null,
  ...over,
});
const ago = (sec: number) => new Date(now.getTime() - sec * 1000);

describe("lateThreshold", () => {
  it("defaults to 24 h from the server", () => {
    expect(lateThreshold(60, {})).toEqual({ seconds: DEFAULT_LATE_AFTER_SEC, source: "server_default" });
  });
  it("takes a bounded env value", () => {
    expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "3600" })).toEqual({ seconds: 3600, source: "env" });
    expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "1" }).seconds).toBe(MIN_LATE_AFTER_SEC);
    expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "999999999" }).seconds).toBe(MAX_LATE_AFTER_SEC);
    expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "9".repeat(400) })).toEqual({
      seconds: MAX_LATE_AFTER_SEC, source: "env",
    });
    expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "99999999999999999999" })).toEqual({
      seconds: MAX_LATE_AFTER_SEC, source: "env",
    });
  });
  it("ignores a malformed env value", () => {
    for (const v of ["", "-5", "1e9", "12abc", "3.5"]) {
      expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: v })).toEqual({
        seconds: DEFAULT_LATE_AFTER_SEC, source: "server_default",
      });
    }
  });
  it("prefers the connection's own threshold, bounded like the column", () => {
    expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "3600" }, 7 * 24 * 3600)).toEqual({
      seconds: 7 * 24 * 3600, source: "connection",
    });
    expect(lateThreshold(60, {}, MIN_LATE_AFTER_SEC)).toEqual({ seconds: MIN_LATE_AFTER_SEC, source: "connection" });
    expect(lateThreshold(60, {}, MAX_LATE_AFTER_SEC)).toEqual({ seconds: MAX_LATE_AFTER_SEC, source: "connection" });
    // Out of bounds, fractional or absent: not used (env or server default instead).
    for (const v of [null, 0, 299, MAX_LATE_AFTER_SEC + 1, 600.5, Number.NaN]) {
      expect(lateThreshold(60, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "3600" }, v)).toEqual({ seconds: 3600, source: "env" });
    }
    // Still never shorter than two poll intervals.
    expect(lateThreshold(3600, {}, 600)).toEqual({ seconds: 7200, source: "poll_floor" });
    expect(lateThreshold(3600, {}, 7200)).toEqual({ seconds: 7200, source: "connection" });
    expect(lateThreshold(3600, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "600" })).toEqual({ seconds: 7200, source: "poll_floor" });
    expect(lateThreshold(3600, {}).source).toBe("server_default");
  });
  it("is never shorter than two poll intervals", () => {
    expect(lateThreshold(3600, { EXTERNAL_HEALTH_LATE_AFTER_SEC: "600" }).seconds).toBe(7200);
  });
});

describe("runCost", () => {
  it("reads Make operations", () => {
    expect(runCost("MAKE", { operations: 12 })).toEqual({ kind: "operations", amount: 12 });
    expect(runCost("MAKE", { operations: "7" })).toEqual({ kind: "operations", amount: 7 });
  });
  it("treats missing or malformed Make operations as unknown", () => {
    for (const raw of [null, {}, { operations: -1 }, { operations: 1.5 }, { operations: "x" }, { operations: Infinity }, []]) {
      expect(runCost("MAKE", raw)).toBeNull();
    }
  });
  it("reads a generic or Zapier money cost only with an ISO currency", () => {
    expect(runCost("GENERIC", { cost: 0.25, currency: "usd" })).toEqual({ kind: "money", amount: 0.25, currency: "USD" });
    expect(runCost("ZAPIER", { cost: 0, currency: "EUR" })).toEqual({ kind: "money", amount: 0, currency: "EUR" });
    expect(runCost("GENERIC", { cost: 1 })).toBeNull();
    expect(runCost("GENERIC", { cost: 1, currency: "dollars" })).toBeNull();
    expect(runCost("GENERIC", { cost: -1, currency: "USD" })).toBeNull();
  });
  it("treats an absurd or overlong amount as unknown", () => {
    expect(runCost("GENERIC", { cost: 1e308, currency: "USD" })).toBeNull();
    expect(runCost("MAKE", { operations: "9".repeat(400) })).toBeNull();
    expect(runCost("MAKE", { operations: 1e13 })).toBeNull();
  });
  it("n8n reports no cost", () => {
    expect(runCost("N8N", { operations: 5, cost: 1, currency: "USD" })).toBeNull();
  });
});

describe("summarizeCost", () => {
  it("never counts an unknown cost as zero", () => {
    const s = summarizeCost("MAKE", [{ raw: { operations: 3 } }, { raw: {} }, { raw: { operations: 4 } }], false);
    expect(s).toMatchObject({ runs: 3, reportedRuns: 2, unknownRuns: 1, operations: 7, allMirroredRunsReported: false });
  });
  it("is complete only when every run reported and nothing was cut", () => {
    expect(summarizeCost("MAKE", [{ raw: { operations: 1 } }], false).allMirroredRunsReported).toBe(true);
    expect(summarizeCost("MAKE", [{ raw: { operations: 1 } }], true).allMirroredRunsReported).toBe(false);
    expect(summarizeCost("MAKE", [], false)).toMatchObject({ allMirroredRunsReported: false, operations: null });
  });
  it("totals money per currency", () => {
    const s = summarizeCost("GENERIC", [
      { raw: { cost: 0.1, currency: "USD" } },
      { raw: { cost: 0.2, currency: "USD" } },
      { raw: { cost: 1, currency: "EUR" } },
    ], false);
    expect(s.money).toEqual([{ currency: "EUR", amount: 1 }, { currency: "USD", amount: 0.3 }]);
    expect(s.operations).toBeNull();
  });
  it("says why n8n has no cost", () => {
    const s = summarizeCost("N8N", [{ raw: { status: "success" } }], false);
    expect(s).toMatchObject({ unavailableReason: "PROVIDER_REPORTS_NO_COST", unknownRuns: 1, operations: null, money: [] });
  });
});

describe("buildHealth", () => {
  const base = { lastFailureAt: null, costRows: [], costTruncated: false, now, env: {} };

  it("a fresh poll without any successful run is NO_SUCCESS, not OK", () => {
    const h = buildHealth({ ...base, conn: conn({ lastPolledAt: now, status: "ACTIVE" }), lastSuccess: null });
    expect(h.verdict).toBe("NO_SUCCESS");
    expect(h.lastSuccess).toBeNull();
    expect(h.query.lastQueriedAt).toBe(now.toISOString());
  });

  it("an old success stays LATE however recent the poll is", () => {
    const h = buildHealth({
      ...base,
      conn: conn({ lastPolledAt: now }),
      lastSuccess: { externalId: "e1", workflowName: "wf", at: ago(DEFAULT_LATE_AFTER_SEC + 90), basis: "finished", raw: { operations: 2 } },
    });
    expect(h.verdict).toBe("LATE");
    expect(h.lateBySec).toBe(90);
    expect(h.lastSuccess).toMatchObject({ externalId: "e1", ageSec: DEFAULT_LATE_AFTER_SEC + 90, cost: { kind: "operations", amount: 2 } });
  });

  it("a recent success is OK even while the poll is failing", () => {
    const h = buildHealth({
      ...base,
      conn: conn({ status: "ERROR", lastError: "n8n API returned 500", lastPolledAt: now }),
      lastSuccess: { externalId: "e2", workflowName: null, at: ago(600), basis: "finished", raw: null },
      lastFailureAt: ago(30),
    });
    expect(h.verdict).toBe("OK");
    expect(h.lateBySec).toBe(0);
    expect(h.query).toEqual({ lastQueriedAt: now.toISOString(), status: "ERROR", error: "n8n API returned 500", enabled: true });
    expect(h.lastFailureAt).toBe(ago(30).toISOString());
  });

  it("the threshold boundary is inclusive", () => {
    const h = buildHealth({
      ...base, conn: conn(),
      lastSuccess: { externalId: "e3", workflowName: null, at: ago(DEFAULT_LATE_AFTER_SEC), basis: "finished", raw: null },
    });
    expect(h.verdict).toBe("OK");
  });

  it("a finish time far in the future is not success evidence", () => {
    const h = buildHealth({
      ...base, conn: conn(),
      lastSuccess: { externalId: "e4", workflowName: null, at: new Date(now.getTime() + 3600_000), basis: "finished", raw: null },
    });
    expect(h.verdict).toBe("NO_SUCCESS");
  });

  it("says when the time is a start-time lower bound", () => {
    const h = buildHealth({
      ...base, conn: conn(),
      lastSuccess: { externalId: "m1", workflowName: null, at: ago(120), basis: "started", raw: { operations: 3 } },
    });
    expect(h.verdict).toBe("OK");
    expect(h.lastSuccess).toMatchObject({ basis: "started", ageSec: 120 });
  });

  it("a weekly automation with its own threshold is OK where the default says LATE", () => {
    const success = { externalId: "w", workflowName: null, at: ago(3 * 24 * 3600), basis: "finished" as const, raw: {} };
    const base = { lastSuccess: success, lastFailureAt: null, costRows: [], costTruncated: false, now, env: {} };
    expect(buildHealth({ ...base, conn: conn() }).verdict).toBe("LATE");
    const own = buildHealth({ ...base, conn: conn({ lateAfterSec: 8 * 24 * 3600 }) });
    expect(own.verdict).toBe("OK");
    expect(own.threshold).toEqual({ seconds: 8 * 24 * 3600, source: "connection" });
  });
  it("reports the threshold it used", () => {
    const h = buildHealth({ ...base, env: { EXTERNAL_HEALTH_LATE_AFTER_SEC: "7200" }, conn: conn(), lastSuccess: null });
    expect(h.threshold).toEqual({ seconds: 7200, source: "env" });
  });
});

describe("observed", () => {
  const seen = new Date("2026-12-21T10:00:00Z");
  it("accepts a provider time up to our last write of the row plus skew", () => {
    expect(observed(new Date(seen.getTime() - 1000), seen)).toBe(true);
    expect(observed(new Date(seen.getTime() + FUTURE_SKEW_MS), seen)).toBe(true);
  });
  it("refuses a time later than we could have seen it, and no time", () => {
    expect(observed(new Date(seen.getTime() + FUTURE_SKEW_MS + 1), seen)).toBe(false);
    expect(observed(null, seen)).toBe(false);
  });
  it("uses the first-observed finish time when the poller recorded one, not the last re-read", () => {
    const firstSeen = new Date(seen.getTime() - 3600_000);
    // Re-read just now (updatedAt) but first seen finished an hour ago: a finish
    // time 30 min after the first sighting is a provider clock running ahead.
    const ahead = new Date(firstSeen.getTime() + 30 * 60_000);
    expect(observed(ahead, seen)).toBe(true);
    expect(observed(ahead, seen, firstSeen)).toBe(false);
    expect(observed(new Date(firstSeen.getTime() + FUTURE_SKEW_MS), seen, firstSeen)).toBe(true);
    expect(observed(new Date(firstSeen.getTime() + FUTURE_SKEW_MS + 1), seen, firstSeen)).toBe(false);
  });
});

describe("generic adapter keeps the provider-reported cost", () => {
  it("keeps a valid cost and currency", () => {
    const ex = normalizeGenericRecord({ id: 1, status: "success", cost: 0.04, currency: "usd" });
    expect(ex?.raw).toEqual({ status: "success", cost: 0.04, currency: "USD" });
  });
  it("drops a cost without a valid currency or with a bad amount", () => {
    expect(normalizeGenericRecord({ id: 1, status: "ok", cost: 5 })?.raw).toEqual({ status: "ok" });
    expect(normalizeGenericRecord({ id: 1, status: "ok", cost: "5", currency: "USD" })?.raw).toEqual({ status: "ok" });
    expect(normalizeGenericRecord({ id: 1, status: "ok", cost: -2, currency: "USD" })?.raw).toEqual({ status: "ok" });
    expect(normalizeGenericRecord({ id: 1, status: "ok", cost: 2, currency: "US Dollar" })?.raw).toEqual({ status: "ok" });
  });
});
