import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: { auth?: unknown; headers: Record<string, string> }, res: { sendStatus(n: number): void }, next: () => void) => {
    if (req.headers["x-test-user"] !== "a") return res.sendStatus(401);
    req.auth = { tenantId: "tenant-a", userId: "user-a" };
    next();
  },
}));
vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: async () => null }));
vi.mock("../../skills-registry/skills.router", () => ({
  currentRevocations: async () => {
    throw new Error("unused");
  },
}));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _r: unknown, n: () => void) => n() }));

const { prismaSkillInstallDeps, skillInstallRouter } = await import("../router");
const { prismaSkillInstallStore } = await import("../prisma-store");
const { world } = await import("./fixture");

let w = world();
let deps = w.deps;
let server: Server;
let base = "";

beforeAll(() => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.use(
    "/s",
    skillInstallRouter(() => deps),
  );
  app.use("/boot", skillInstallRouter());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/s`;
});
afterAll(() => {
  server.close();
});
afterEach(() => {
  delete process.env.SKILL_INSTALL_AUTHORITY;
  w = world();
  deps = w.deps;
});

const post = (path: string, body: unknown, user = "a") =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": user },
    body: JSON.stringify(body),
  });

describe("skill install router", () => {
  it("is 404 while the flag is off, even unauthenticated", async () => {
    expect((await post("/decisions", w.request())).status).toBe(404);
    expect((await post("/decisions", w.request(), "nobody")).status).toBe(404);
    process.env.SKILL_INSTALL_AUTHORITY = "1";
    expect((await post("/decisions", w.request())).status).toBe(404);
  });

  it("as mounted at boot: 404 while the flag is off, wired to the database store when it is on", async () => {
    const send = (path: string, user: string) =>
      fetch(base.replace(/\/s$/, "/boot") + path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-user": user },
        body: "{}",
      });
    expect((await send("/decisions", "a")).status).toBe(404);
    expect((await send("/consume", "a")).status).toBe(404);
    process.env.SKILL_INSTALL_AUTHORITY = "true";
    expect((await send("/decisions", "nobody")).status).toBe(401);
    expect((await send("/decisions", "a")).status).toBe(409);
    expect((await send("/consume", "a")).status).toBe(409);
    expect(prismaSkillInstallDeps().store).toBe(prismaSkillInstallStore);
  });

  it("refuses with the same 409 when the revocation list is unavailable", async () => {
    process.env.SKILL_INSTALL_AUTHORITY = "true";
    w.deps.revocations = async () => {
      throw Object.assign(new Error("skill registry signing is not configured"), { statusCode: 503 });
    };
    const res = await post("/decisions", w.request());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "refused" });
  });

  it("needs a signed-in user", async () => {
    process.env.SKILL_INSTALL_AUTHORITY = "true";
    expect((await post("/decisions", w.request(), "nobody")).status).toBe(401);
  });

  it("issues once and consumes once, private and uncached", async () => {
    process.env.SKILL_INSTALL_AUTHORITY = "true";
    const res = await post("/decisions", w.request());
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const out = await res.json();
    expect(out.current).toEqual(out.approval.decision);
    expect(out.revocations.signedList).toBe(w.state.revocations.signedList);
    const body = { id: out.approval.id, decision: out.approval.decision, signedList: out.revocations.signedList };
    const first = await post("/consume", body);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ consumed: true });
    const again = await post("/consume", body);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "refused" });
  });

  it("answers every refusal with the same 409", async () => {
    process.env.SKILL_INSTALL_AUTHORITY = "true";
    w.state.role = "MEMBER";
    const a = await post("/decisions", w.request());
    const b = await post("/decisions", { nonsense: true });
    expect([a.status, b.status]).toEqual([409, 409]);
    // A NUL would make Postgres raise: it is refused before any read.
    w.state.role = "ADMIN";
    w.deps.readVersion = async () => {
      throw new Error("must not be reached");
    };
    expect((await post("/decisions", w.request({ target: "a\u0000b" }))).status).toBe(409);
    expect(await a.json()).toEqual(await b.json());
  });
});
