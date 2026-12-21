// MAL-01 b: the usage report route is off by default and maps store results.
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const record = vi.hoisted(() => vi.fn());
const role = vi.hoisted(() => ({ value: "ADMIN" }));
vi.mock("../../middleware/auth", () => ({
  authMiddleware: (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { tenantId: "t1", userId: "u1", role: role.value }; next();
  },
}));
vi.mock("../../lib/db", () => ({ tenantTx: (fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("../../lib/usage-report-store", () => ({ recordUsageReport: record }));

async function post(body: unknown) {
  const { usageReportRouter } = await import("./usage-report-router");
  const app = express().use(express.json()).use("/spend", usageReportRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/spend/usage-reports`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
    return { status: res.status, body: json };
  } finally { server.close(); }
}

afterEach(() => { vi.unstubAllEnvs(); record.mockReset(); role.value = "ADMIN"; });

describe("POST /spend/usage-reports", () => {
  it("is 404 and never reaches the store while PROVIDER_SPEND_CAP is off", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect((await post({})).status).toBe(404);
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses a MEMBER: a report moves budgets, the same bar as billing:budget", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    role.value = "MEMBER";
    expect((await post({})).status).toBe(403);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "recorded", costMicros: "42" }, 201],
    [{ status: "quota" }, 429],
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
    expect(record).toHaveBeenCalledWith({}, "t1", { version: "client-usage-report.v1" });
  });
});
