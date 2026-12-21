// EKP-03: route shell for a member's own provider key. Service is mocked; the
// real-Postgres proof is __tests__/db/ekp-03-run-path.db.test.ts.
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const svc = vi.hoisted(() => ({ list: vi.fn(), register: vi.fn() }));
vi.mock("../../../services/member-provider-key", () => ({
  listOwnMemberProviders: (...a: unknown[]) => svc.list(...a),
  registerOwnMemberProviderKey: (...a: unknown[]) => svc.register(...a),
  MEMBER_PROVIDERS: ["ANTHROPIC", "OPENAI"],
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { tenantId: "t1", userId: "u1", role: "ADMIN" };
    next();
  },
}));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, n: () => void) => n() }));

let base = "";
let server: import("node:http").Server;
beforeAll(async () => {
  const { memberProviderKeysRouter } = await import("../member-provider-keys-router");
  const { errorHandler } = await import("../../../middleware/error");
  const app = express();
  app.use(express.json());
  app.use("/k", memberProviderKeysRouter);
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/k`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => {
  vi.unstubAllEnvs();
  svc.list.mockReset().mockResolvedValue(["OPENAI"]);
  svc.register.mockReset().mockResolvedValue(undefined);
});

const req = (method: string, path: string, body?: unknown) => fetch(base + path, {
  method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
});

describe("member provider keys router (EKP-03)", () => {
  it("is 404 for every route while MEMBER_PROVIDER_KEYS is off, and touches nothing", async () => {
    for (const [m, p] of [["GET", "/c1"], ["PUT", "/c1/OPENAI"], ["DELETE", "/c1/OPENAI"]] as const) {
      expect((await req(m, p, m === "PUT" ? { apiKey: "sk-synthetic" } : undefined)).status).toBe(404);
    }
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "1");
    expect((await req("GET", "/c1")).status).toBe(404);
    expect(svc.list).not.toHaveBeenCalled();
    expect(svc.register).not.toHaveBeenCalled();
  });

  it("passes only the session identity, the team and the provider", async () => {
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
    expect((await req("PUT", "/c1/OPENAI", { apiKey: "sk-synthetic" })).status).toBe(204);
    expect(svc.register).toHaveBeenCalledWith({ tenantId: "t1", userId: "u1" }, { companyId: "c1", provider: "OPENAI" }, "sk-synthetic");
    expect((await req("DELETE", "/c1/OPENAI")).status).toBe(204);
    expect(svc.register).toHaveBeenLastCalledWith({ tenantId: "t1", userId: "u1" }, { companyId: "c1", provider: "OPENAI" }, null);
    const listed = await req("GET", "/c1");
    expect(await listed.json()).toEqual({ providers: ["OPENAI"] });
    expect(svc.list).toHaveBeenCalledWith({ tenantId: "t1", userId: "u1" }, "c1");
  });

  it("refuses owner fields, unknown providers and empty keys before the service", async () => {
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
    expect((await req("PUT", "/c1/OPENAI", { apiKey: "k", userId: "u2" })).status).toBe(400);
    expect((await req("PUT", "/c1/OPENAI", { apiKey: "" })).status).toBe(400);
    expect((await req("PUT", "/c1/OPENAI", {})).status).toBe(400);
    expect((await req("PUT", "/c1/GROQ", { apiKey: "k" })).status).toBe(404);
    expect((await req("DELETE", "/c1/openai")).status).toBe(404);
    expect(svc.register).not.toHaveBeenCalled();
  });

  it("collapses every service failure into one fixed 404 without detail", async () => {
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
    svc.register.mockRejectedValue(new Error("sk-synthetic leaked detail"));
    svc.list.mockRejectedValue(new Error("not a member"));
    for (const r of [await req("PUT", "/c1/OPENAI", { apiKey: "sk-synthetic" }), await req("GET", "/c1")]) {
      expect(r.status).toBe(404);
      const text = await r.text();
      expect(text).toContain("Member credential unavailable");
      expect(text).not.toContain("leaked");
      expect(text).not.toContain("not a member");
    }
  });
});
