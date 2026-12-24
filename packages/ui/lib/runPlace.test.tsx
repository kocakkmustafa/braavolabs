/** MOB-04: the place of work on the web: server, computer with its name, unknown only where it is unknown. */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }));
import RunPlace from "../components/RunPlace";
import { detailPlace, listPlace, stampRuns } from "./runPlace";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const startedAt = "2026-12-24T11:59:00.000Z";
const proven = () => {
  const sessionId = randomUUID();
  return {
    id: "r1", status: "RUNNING", executionHost: "computer", steps: [{ id: "s1", status: "RUNNING", startedAt }],
    executionAssignment: { runId: "r1", stepId: "s1", sessionId, revision: 3, computer: "0a1b2c3d4e5f", startedAt, ttlMs: 10_000 },
    workSessionUsage: { version: "work-session-usage.v1", operation: "replace", closed: false, sessionId, revision: 3, jobs: [{ runId: "r1" }] },
  } as any;
};
const html = (run: object, detail = false) => renderToStaticMarkup(<RunPlace run={run} detail={detail} />);
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("list row", () => {
  it("only the two exact words, only while it runs", () => {
    for (const host of ["server", "computer"]) expect(listPlace({ status: "RUNNING", executionHost: host }, NOW)?.host).toBe(host);
    for (const run of [{ status: "RUNNING" }, { status: "RUNNING", executionHost: "unknown" }, { status: "RUNNING", executionHost: "Server" }, { status: "PAUSED", executionHost: "server" }, null])
      expect(listPlace(run, NOW)).toBeNull();
  });
  it("is drawn from a stamped answer, goes with its age, never names the computer", () => {
    const run = proven();
    expect(html(run)).toBe("");
    stampRuns({ runs: [run] });
    expect(html(run)).toContain("computer");
    expect(html(run)).not.toContain("0a1b2c3d4e5f");
    vi.setSystemTime(NOW + 60_000);
    expect(html(run)).toBe("");
  });
});

describe("page of one run", () => {
  it("names the computer only with the proof of the same answer", () => {
    expect(detailPlace(proven(), NOW)).toEqual({ host: "computer", computer: "0a1b2c3d4e5f", until: NOW + 10_000 });
    const spoils: Array<(r: any) => void> = [
      (r) => { r.executionAssignment.stepId = "s2"; },
      (r) => { r.workSessionUsage.closed = true; },
      (r) => { r.executionAssignment.revision = 2; },
      (r) => { r.executionAssignment.ttlMs = 99_999; },
      (r) => { r.steps.push({ ...r.steps[0] }); },
      (r) => { delete r.executionAssignment; },
    ];
    for (const spoil of spoils) {
      const r = proven();
      spoil(r);
      expect(detailPlace(r, NOW)).toEqual({ host: "unknown", until: NOW + 15_000 });
    }
  });
  it("server and unknown are said; an absent answer (switch off) and an ended run say nothing", () => {
    expect(detailPlace({ status: "RUNNING", executionHost: "server" }, NOW)?.host).toBe("server");
    expect(detailPlace({ status: "RUNNING", executionHost: "unknown" }, NOW)?.host).toBe("unknown");
    expect(detailPlace({ status: "RUNNING" }, NOW)).toBeNull();
    expect(detailPlace({ status: "COMPLETED", executionHost: "server" }, NOW)).toBeNull();
    expect(html(stampRuns(proven()), true)).toContain("0a1b2c3d4e5f");
  });
});
