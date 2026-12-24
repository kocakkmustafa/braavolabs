import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { request, type Server } from "node:http";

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
const limiter = vi.hoisted(() => ({ counted: 0, full: false }));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_q: unknown, res: { sendStatus(n: number): void }, next: () => void) => {
    limiter.counted++;
    return limiter.full ? res.sendStatus(429) : next();
  },
}));

const { consumeBodyParser, prismaSkillInstallDeps, skillInstallRouter } = await import("../router");
const { prismaSkillInstallStore } = await import("../prisma-store");
const { signedRevocations, world } = await import("./fixture");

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
  Object.assign(limiter, { counted: 0, full: false });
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

  // The order of index.ts: the parser of /consume, then the global one, then the router.
  describe("the size of the returned list", () => {
    const send = async (path: string, body: unknown, user = "a") => {
      const app = express();
      app.use("/s/consume", consumeBodyParser());
      app.use(express.json({ limit: "1mb" }));
      app.use(
        "/s",
        skillInstallRouter(() => deps),
      );
      app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.sendStatus(err.status ?? 500);
      });
      const one = app.listen(0);
      try {
        // Not fetch: a refusal may come before the whole body is sent, and the rest of the sending then fails.
        return await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request(
            {
              host: "127.0.0.1",
              port: (one.address() as AddressInfo).port,
              path: `/s${path}`,
              method: "POST",
              headers: { "content-type": "application/json", "x-test-user": user },
            },
            (res) => {
              let text = "";
              res.on("data", (chunk) => (text += chunk));
              res.on("end", () => resolve({ status: res.statusCode!, body: text }));
            },
          );
          req.on("error", reject);
          req.end(typeof body === "string" ? body : JSON.stringify(body));
        });
      } finally {
        one.closeAllConnections();
        one.close();
      }
    };
    const list = (mb: number) => ({ signedList: "x".repeat(mb * 1024 * 1024) });

    it("spends an approval whose signed list is larger than 1 MB", async () => {
      process.env.SKILL_INSTALL_AUTHORITY = "true";
      w.state.revocations = signedRevocations(
        w.reg.key,
        Array.from({ length: 4000 }, (_, i) => ({
          name: `other-${i}`,
          version: "1.0.0",
          sha256: "a".repeat(64),
          reason: "r".repeat(300),
          revokedAt: "2026-12-20T08:00:00.000Z",
        })),
      );
      const { approval, revocations } = JSON.parse((await send("/decisions", w.request())).body);
      expect(revocations.signedList.length).toBeGreaterThan(1024 * 1024);
      const body = { id: approval.id, decision: approval.decision, signedList: revocations.signedList };
      expect(await send("/consume", body)).toEqual({ status: 200, body: '{"consumed":true}' });
    });

    it("stops at its own limit, and every other call stays at 1 MB", async () => {
      process.env.SKILL_INSTALL_AUTHORITY = "true";
      expect((await send("/consume", list(9))).status).toBe(413);
      expect((await send("/decisions", list(2))).status).toBe(413);
    });

    it("counts each call once, and reads no large body beyond the rate limit", async () => {
      process.env.SKILL_INSTALL_AUTHORITY = "true";
      expect((await send("/consume", {})).status).toBe(409);
      expect((await send("/decisions", {})).status).toBe(409);
      expect(limiter.counted).toBe(2);
      limiter.full = true;
      // Not 400: the body was not parsed.
      expect((await send("/consume", "{broken")).status).toBe(429);
      limiter.full = false;
      expect((await send("/consume", "{broken")).status).toBe(400);
      // A longer address is not this one: the global limit applies.
      expect((await send("/consume/more", list(2))).status).toBe(413);
    });

    it("answers 401 without a sign-in and keeps the global limit while the switch is off", async () => {
      expect((await send("/consume", list(2))).status).toBe(413);
      expect((await send("/consume", {})).status).toBe(404);
      process.env.SKILL_INSTALL_AUTHORITY = "true";
      expect((await send("/consume", {}, "nobody")).status).toBe(401);
      expect((await send("/consume", "{broken", "nobody")).status).toBe(401);
    });
  });
});
