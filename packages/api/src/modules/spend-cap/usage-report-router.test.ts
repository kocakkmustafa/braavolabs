// MAL-01 b: the usage report route is off by default and maps store results.
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const record = vi.hoisted(() => vi.fn());
const settle = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
const { known, refused, unusual, settleMany, correct } = vi.hoisted(() => ({ known: vi.fn(), refused: vi.fn(), unusual: vi.fn(), settleMany: vi.fn(), correct: vi.fn() }));
const role = vi.hoisted(() => ({ value: "ADMIN" }));
vi.mock("../../middleware/auth", () => ({
  authMiddleware: (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { tenantId: "t1", userId: "u1", role: role.value }; next();
  },
}));
const limited = vi.hoisted(() => ({ keys: [] as unknown[] }));
vi.mock("../../middleware/rateLimit", () => ({
  rateLimit: (o: { identify: (req: unknown) => unknown }) => (req: unknown, _res: unknown, next: () => void) => {
    limited.keys.push(o.identify(req)); next();
  },
}));
vi.mock("../../lib/db", () => ({ tenantTx: (fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("../../lib/usage-report-store", () => ({ recordUsageReport: record, settleUsageReport: settle,
  listUnknownReports: list, readUsageReports: read, listKnownReports: known, listRefusedReports: refused, listUnusualCache: unusual,
  settleUsageReports: settleMany, correctUsageReport: correct }));

async function post(body: unknown, path = "/usage-reports", method = "POST") {
  const { usageReportRouter } = await import("./usage-report-router");
  const app = express().use(express.json()).use("/spend", usageReportRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/spend${path}`, {
      method, headers: { "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
    const json = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
    return { status: res.status, body: json };
  } finally { server.close(); }
}

afterEach(() => { vi.unstubAllEnvs(); record.mockReset(); settle.mockReset(); list.mockReset(); read.mockReset();
  for (const f of [known, refused, unusual, settleMany, correct]) f.mockReset();
  role.value = "ADMIN"; });

describe("GET /spend/usage-reports", () => {
  const ask = () => post(null, "/usage-reports?companyId=c1&source=s", "GET");

  it("is 404 while the spend cap is off", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect((await ask()).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([["ADMIN", "tenant"], ["OWNER", "tenant"], ["MEMBER", "own"]])("%s reads with reach %s", async (who, reach) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    role.value = who;
    read.mockResolvedValue({ status: "ok", reports: [], next: null });
    expect(await ask()).toEqual({ status: 200, body: { version: "usage-report-list.v1", reports: [], next: null } });
    expect(read).toHaveBeenCalledWith({}, "t1", { userId: "u1", reach }, { companyId: "c1", source: "s" });
  });

  it("refuses an unknown role and maps the refusals of the store", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    role.value = "GUEST";
    expect((await ask()).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
    role.value = "MEMBER";
    read.mockResolvedValueOnce({ status: "invalid" }).mockResolvedValueOnce({ status: "unknown-scope" });
    expect(await ask()).toEqual({ status: 400, body: { status: "invalid" } });
    expect(await ask()).toEqual({ status: 404, body: { status: "unknown-scope" } });
  });
});

describe("POST /spend/usage-reports", () => {
  it("is 404 and never reaches the store while PROVIDER_SPEND_CAP is off", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect((await post({})).status).toBe(404);
    expect(record).not.toHaveBeenCalled();
  });

  it("passes a MEMBER as an own-calls reporter and an ADMIN as a tenant-wide one, never from the body", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    record.mockResolvedValue({ status: "unknown-scope" });
    role.value = "MEMBER";
    expect((await post({ reach: "tenant" })).status).toBe(404);
    expect(record).toHaveBeenLastCalledWith({}, "t1", { userId: "u1", reach: "own" }, { reach: "tenant" });
    role.value = "OWNER";
    await post({});
    expect(record).toHaveBeenLastCalledWith({}, "t1", { userId: "u1", reach: "tenant" }, {});
  });

  it("is rate limited per person, not per tenant", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    record.mockResolvedValue({ status: "invalid" });
    limited.keys.length = 0;
    await post({});
    expect(limited.keys).toEqual(["t1:u1"]);
  });

  it("refuses an unknown role", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    role.value = "GUEST";
    expect((await post({})).status).toBe(403);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "recorded", costMicros: "42" }, 201],
    [{ status: "quota", reason: "member-daily", traced: true }, 429],
    [{ status: "duplicate", costMicros: null }, 200],
    [{ status: "conflict" }, 409],
    [{ status: "unknown-scope" }, 404],
    [{ status: "invalid" }, 400],
  ])("maps %o to %i with the tenant from auth", async (result, code) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    record.mockResolvedValue(result);
    const res = await post({ version: "client-usage-report.v1" });
    expect(res.status).toBe(code);
    expect(res.body).toEqual(result);
    expect(record).toHaveBeenCalledWith({}, "t1", { userId: "u1", reach: "tenant" }, { version: "client-usage-report.v1" });
  });
});

describe("unknown-cost reports: list and settlement", () => {
  const SETTLE = "/usage-reports/cli%3Acall-1/settlement";
  it("is 404 while the flag is off and 403 for a MEMBER", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect((await post({}, SETTLE)).status).toBe(404);
    expect((await post(null, "/usage-reports/unknown-cost", "GET")).status).toBe(404);
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    role.value = "MEMBER";
    expect((await post({}, SETTLE)).status).toBe(403);
    expect((await post(null, "/usage-reports/unknown-cost", "GET")).status).toBe(403);
    expect(settle).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "settled", costMicros: "5" }, 201],
    [{ status: "duplicate", costMicros: "5" }, 200],
    [{ status: "conflict" }, 409],
    [{ status: "cost-known" }, 409],
    [{ status: "unknown-report" }, 404],
    [{ status: "invalid" }, 400],
  ])("maps settlement %o to %i with tenant and person from auth", async (result, code) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    settle.mockResolvedValue(result);
    const res = await post({ costMicros: "5" }, SETTLE);
    expect(res).toEqual({ status: code, body: result });
    expect(settle).toHaveBeenCalledWith({}, "t1", "u1", "cli:call-1", { costMicros: "5" });
  });

  it("lists with a checked cursor and refuses a bad call id", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    list.mockResolvedValue({ reports: [], next: null });
    expect(await post(null, "/usage-reports/unknown-cost?after=c1", "GET")).toEqual({ status: 200, body: { reports: [], next: null } });
    expect(list).toHaveBeenCalledWith({}, "t1", "c1");
    expect((await post(null, "/usage-reports/unknown-cost?after=a%20b", "GET")).status).toBe(400);
    expect((await post({}, "/usage-reports/a%20b/settlement")).status).toBe(400);
    expect(settle).not.toHaveBeenCalled();
  });
});

describe("MAL-01: settle many, correct, and what a cap refused", () => {
  const MANY = "/usage-reports/settlements", FIX = "/usage-reports/cli%3Acall-1/correction";

  it("answers a report above a member's size as invalid, with the cap and the trace", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    record.mockResolvedValue({ status: "too-large", reason: "token-cap", traced: true });
    expect(await post({})).toEqual({ status: 400, body: { status: "invalid", reason: "token-cap", traced: true } });
  });

  it("is 404 while the flag is off and 403 for a MEMBER, on every new route", async () => {
    const all = () => Promise.all([post({}, MANY), post({}, FIX), post(null, "/usage-reports/refused", "GET"), post(null, "/usage-reports/known-cost", "GET"),
      post(null, "/usage-reports/unusual-cache", "GET")]);
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect((await all()).map(r => r.status)).toEqual([404, 404, 404, 404, 404]);
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    role.value = "MEMBER";
    expect((await all()).map(r => r.status)).toEqual([403, 403, 403, 403, 403]);
    for (const f of [known, refused, unusual, settleMany, correct]) expect(f).not.toHaveBeenCalled();
  });

  it("settles many with tenant and person from auth", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    settleMany.mockResolvedValueOnce({ status: "ok", results: [{ callId: "a", status: "settled", costMicros: "1" }], remaining: 2 })
      .mockResolvedValueOnce({ status: "invalid" });
    expect(await post({ x: 1 }, MANY)).toEqual({ status: 200, body: { version: "usage-report-settlement-results.v1",
      results: [{ callId: "a", status: "settled", costMicros: "1" }], remaining: 2 } });
    expect(settleMany).toHaveBeenCalledWith({}, "t1", "u1", { x: 1 });
    expect((await post({}, MANY)).status).toBe(400);
  });

  it.each([
    [{ status: "corrected", costMicros: "5" }, 201],
    [{ status: "duplicate", costMicros: "5" }, 200],
    [{ status: "conflict", costMicros: "7" }, 409],
    [{ status: "cost-unknown" }, 409],
    [{ status: "unknown-report" }, 404],
    [{ status: "invalid" }, 400],
  ])("maps correction %o to %i", async (result, code) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    correct.mockResolvedValue(result);
    expect(await post({ y: 1 }, FIX)).toEqual({ status: code, body: result });
    expect(correct).toHaveBeenCalledWith({}, "t1", "u1", "cli:call-1", { y: 1 });
  });

  it("lists known, refused and unusual reports with a checked cursor", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    known.mockResolvedValue({ reports: [], next: null }); refused.mockResolvedValue({ reports: [], next: null });
    expect((await post(null, "/usage-reports/known-cost?after=a.1", "GET")).status).toBe(200);
    expect(known).toHaveBeenCalledWith({}, "t1", "a.1");
    expect((await post(null, "/usage-reports/refused", "GET")).status).toBe(200);
    expect(refused).toHaveBeenCalledWith({}, "t1", undefined);
    expect((await post(null, "/usage-reports/refused?after=a%20b", "GET")).status).toBe(400);
    unusual.mockResolvedValue({ calls: [], next: null });
    expect(await post(null, "/usage-reports/unusual-cache?after=r1", "GET")).toEqual({ status: 200, body: { calls: [], next: null } });
    expect(unusual).toHaveBeenCalledWith({}, "t1", "r1");
  });
});
