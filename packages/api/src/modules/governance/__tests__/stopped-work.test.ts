/**
 * ONY-05: the global Stop for model calls that belong to no run. The real shared model function and the real agent loop;
 * only the network and the database are replaced. "Nothing was sent" is the count of network calls.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ wire: vi.fn(), rows: [] as Array<Record<string, unknown>>, reads: 0, broken: 0 }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/ssrf", async (original) => ({ ...await original<object>(), safeExternalFetch: h.wire }));
vi.mock("../../../lib/db", () => ({
  tenantTx: vi.fn(),
  prisma: { activityLog: { findMany: async ({ where }: { where: { tenantId: string; OR: Array<{ resource: string; resourceId: string }> } }) => {
    h.reads++;
    if (h.broken-- > 0) throw new Error("db down");
    return h.rows.filter((r) => r.tenantId === where.tenantId && where.OR.some((k) => k.resource === r.resource && k.resourceId === r.resourceId));
  } } },
}));

import { chatCompletion, type AIClientConfig } from "../../../services/ai-client";
import { runWithTenant } from "../../../lib/tenant-context";
import { errorHandler } from "../../../middleware/error";
import { ScopeStopError } from "../../pipeline/scope-stop-guard";
import { runAgentLoop } from "../../agent/claude";

const config = { provider: "OLLAMA", model: "llama3.1", apiKey: "", baseUrl: "http://localhost:11434/v1" } as AIClientConfig;
const ask = (options?: Parameters<typeof chatCompletion>[4]) => chatCompletion(config, "s", [{ role: "user", content: "hi" }], 8, options);
const stop = (resource: "tenant" | "company", resourceId: string, tenantId = "t1") =>
  h.rows.push({ id: `l${h.rows.length}`, tenantId, action: "governance.global_stop", resource, resourceId, actor: "u", details: {}, createdAt: new Date() });

beforeEach(() => {
  h.rows = []; h.reads = 0; h.broken = 0;
  h.wire.mockReset().mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} }),
    { status: 200, headers: { "content-type": "application/json" } }));
  process.env.GOVERNANCE_SCOPE_STOP = "true";
});
afterEach(() => { delete process.env.GOVERNANCE_SCOPE_STOP; });

describe("global Stop outside a run", () => {
  it("refuses before anything is sent, by the given tenant or the tenant of the request", async () => {
    stop("tenant", "t1");
    await expect(ask({ tenantId: "t1" })).rejects.toBeInstanceOf(ScopeStopError);
    await expect(runWithTenant("t1", () => ask())).rejects.toThrow("Global stop is engaged (tenant)");
    expect(h.wire).not.toHaveBeenCalled();
    await expect(runWithTenant("t2", () => ask())).resolves.toMatchObject({ content: "ok" });
  });

  it("a Stop of one company refuses only the calls that name it", async () => {
    stop("company", "c1");
    await expect(ask({ tenantId: "t1", stopScope: { companyId: "c1" } })).rejects.toThrow("Global stop is engaged (company)");
    expect(h.wire).not.toHaveBeenCalled();
    await ask({ tenantId: "t1", stopScope: { companyId: "c2" } });
    await ask({ tenantId: "t1" });
    expect(h.wire).toHaveBeenCalledTimes(2);
  });

  it("an unreadable Stop refuses after one more try; one lost read does not", async () => {
    h.broken = 1;
    await ask({ tenantId: "t1" });
    h.broken = 2;
    await expect(ask({ tenantId: "t1" })).rejects.toThrow("Stop state could not be read");
    expect(h.wire).toHaveBeenCalledTimes(1);
  });

  it("a run is left to its own gate; with the switch off nothing is read", async () => {
    stop("tenant", "t1");
    await ask({ tenantId: "t1", stopScope: false });
    delete process.env.GOVERNANCE_SCOPE_STOP;
    await ask({ tenantId: "t1" });
    expect(h.reads).toBe(0);
    expect(h.wire).toHaveBeenCalledTimes(2);
  });

  it("an agent loop without a run is refused too, with its company", async () => {
    stop("company", "c1");
    const loop = (companyId: string) => runAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: [], tenantId: "t1", companyId, aiConfigOverride: config });
    await expect(loop("c1")).rejects.toBeInstanceOf(ScopeStopError);
    expect(h.wire).not.toHaveBeenCalled();
    await expect(loop("c2")).resolves.toBeDefined();
  });

  it("a Stop between two tries ends the call and says that one had left", async () => {
    vi.useFakeTimers();
    const wire = vi.fn(async () => { stop("tenant", "t1"); return new Response("busy", { status: 503 }); });
    vi.stubGlobal("fetch", wire);
    try {
      const google = { provider: "GOOGLE", model: "gemini-2.5-pro", apiKey: randomUUID() } as AIClientConfig;
      const loop = () => runAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: [], tenantId: "t1", aiConfigOverride: google }).catch((e) => e);
      const first = loop();
      await vi.runAllTimersAsync();
      expect(await first).toMatchObject({ message: "Global stop is engaged (tenant)", afterSend: true });
      expect(wire).toHaveBeenCalledTimes(1);
      expect(await loop()).toMatchObject({ message: "Global stop is engaged (tenant)", afterSend: false });
      expect(wire).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  it("the caller gets 409 and a stable code", () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    errorHandler(new ScopeStopError("Global stop is engaged (tenant)"), { headers: {} } as never, res as never, vi.fn());
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: "Global stop is engaged (tenant)", code: "SCOPE_STOPPED", errorReason: { code: "SCOPE_STOPPED", params: { scope: "tenant" } } });
  });
});
