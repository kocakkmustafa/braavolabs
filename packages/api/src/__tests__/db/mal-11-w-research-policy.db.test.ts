// MAL-11 w: the team model policy through every research route, whole path, with TEAM_MODEL_POLICIES set.
// Real: HTTP, access token, router, membership check, research/compare/cascade services, agent loop, provider
// client, policy and PostgreSQL (schema owner, and the restricted aicos_app role in CI). Stood in: only the
// socket (safeExternalFetch) and the search provider. No request leaves the process, no real key.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

const wire = vi.hoisted(() => ({
  calls: [] as Array<{ model: string; effort?: string }>,
  /** Runs while the n-th model call is on the wire (1-based). */
  during: undefined as undefined | ((n: number) => Promise<unknown>),
  /** The first model call asks for more sources instead of answering. */
  followUp: false,
}));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (url: string, init?: { method?: string; body?: unknown }) => {
    if (init?.method !== "POST") {
      return String(url).endsWith("/robots.txt") ? new Response("", { status: 404 })
        : new Response("<title>Page</title><p>A synthetic source.</p>", { status: 200, headers: { "content-type": "text/html" } });
    }
    const body = JSON.parse(String(init.body));
    wire.calls.push({ model: body.model, ...(body.reasoning_effort !== undefined ? { effort: body.reasoning_effort } : {}) });
    await wire.during?.(wire.calls.length);
    // one reply that every research prompt can read
    const content = JSON.stringify(wire.followUp && wire.calls.length === 1 ? { done: false, followUps: ["more"] } : { done: true, findings: { summary: "found", claims: [] }, answer: "A complete synthetic answer that is long enough to trust.",
      confidence: 0.9, synthesis: "same", consensus: [], disagreements: [], finalAnswer: "final" });
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));

const GOOD = { provider: "CEREBRAS", model: "gpt-oss-120b" } as const;
const OTHER = { provider: "DEEPSEEK", model: "deepseek-chat" } as const;
/** Of a higher tier, so a cascade can escalate to it. */
const HIGHER = { provider: "OPENAI", model: "gpt-4-turbo" } as const;
const QUERY = "a synthetic question";
const DENIED = "Team model policy denied dispatch";
type Model = { provider: string; model: string };
type Rule = { tenantId: string; companyId: string; allowed: Model[]; maxEffort?: string };

describe.skipIf(!hasTestDb)("MAL-11 w: team model policy through the research routes", () => {
  let db: ReturnType<typeof makeClient>;
  let server: Server;
  let base: string;
  let encrypt: typeof import("../../lib/encryption").encryptForTenant;
  let setSearch: typeof import("../../modules/research/research.service").setSearchProviderForTests;
  const tenants: string[] = [];

  beforeAll(async () => {
    db = makeClient();
    ({ encryptForTenant: encrypt } = await import("../../lib/encryption"));
    ({ setSearchProviderForTests: setSearch } = await import("../../modules/research/research.service"));
    const { researchRouter } = await import("../../modules/research/research.router");
    const { errorHandler } = await import("../../middleware/error");
    setSearch({ search: async () => [{ url: "https://source.example/page", title: "Page", snippet: "" }] });
    const app = express();
    app.use(express.json());
    app.use("/research", researchRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", done); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/research`;
  });
  beforeEach(() => { wire.calls = []; wire.during = undefined; wire.followUp = false; });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    setSearch(null);
    await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function setup(models: readonly Model[] = [GOOD]) {
    const { tenantId, companyId } = await seedTenant(db, "mal11w");
    tenants.push(tenantId);
    for (const [i, m] of models.entries()) {
      await db.userAIConfig.create({ data: { tenantId, provider: m.provider as never, model: m.model, isDefault: i === 0,
        encryptedApiKey: encrypt("synthetic-not-a-key", tenantId), createdAt: new Date(Date.now() + i * 1000) } });
    }
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    const { id: membership } = await db.companyMember.create({ data: { tenantId, userId, companyId } });
    const token = jwt.sign({ userId, tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    const company = async (member: boolean) => {
      const id = randomUUID();
      await db.company.create({ data: { id, tenantId, name: "second", slug: `second-${id}`, status: "ACTIVE" } });
      if (member) await db.companyMember.create({ data: { tenantId, userId, companyId: id } });
      return id;
    };
    const post = async (path: string, body: object) => {
      const res = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    /** Starts a session and reads it over HTTP until it ended. */
    const session = async (path: string, body: object) => {
      const started = await post(path, body);
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      return vi.waitFor(async () => {
        const res = await fetch(`${base}/${started.body.id}`, { headers: { authorization: `Bearer ${token}` } });
        const row = await res.json() as Record<string, any>;
        expect(row.status).toMatch(/^(COMPLETED|FAILED)$/);
        return row;
      }, { timeout: 15_000, interval: 50 });
    };
    const policy = (rule: Partial<Rule> = {}, ...more: Rule[]) =>
      vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId, companyId, allowed: [GOOD], ...rule }, ...more]));
    return { tenantId, companyId, userId, membership, company, post, session, policy,
      removeMember: () => db.companyMember.delete({ where: { id: membership } }),
      demote: () => db.user.update({ where: { id: userId }, data: { role: "MEMBER" } }) };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** Every way a research request reaches a model. `calls` = model calls of one request with one configured provider. */
  const ROUTES = {
    "POST /": { calls: 1, run: (s: Setup, companyId: string) => s.session("/", { companyId, query: QUERY }) },
    "POST / multiModel": { calls: 3, run: (s: Setup, companyId: string) => s.session("/", { companyId, query: QUERY, multiModel: true }) },
    "POST /compare": { calls: 2, run: (s: Setup, companyId: string) => s.session("/compare", { companyId, query: QUERY }) },
    "POST /compare debate": { calls: 2, run: (s: Setup, companyId: string) => s.session("/compare", { companyId, query: QUERY, debateRounds: 1 }) },
    "POST /compare/selected": { calls: 2, run: (s: Setup, companyId: string, model: Model = GOOD) =>
      s.session("/compare/selected", { companyId, query: QUERY, selections: [{ ...model, ...(model === GOOD ? { reasoningEffort: "high" } : {}) }] }) },
    "POST /cascade": { calls: 1, run: (s: Setup, companyId: string) => s.post("/cascade", { companyId, prompt: QUERY }) },
    "POST /cascade/selected": { calls: 1, run: (s: Setup, companyId: string, model: Model = GOOD) =>
      s.post("/cascade/selected", { companyId, prompt: QUERY, selection: { ...model, ...(model === GOOD ? { reasoningEffort: "high" } : {}) } }) },
  } satisfies Record<string, { calls: number; run: (s: Setup, companyId: string, model?: Model) => Promise<Record<string, any>> }>;
  const routes = Object.entries(ROUTES) as Array<[string, { calls: number; run: (s: Setup, companyId: string, model?: Model) => Promise<Record<string, any>> }]>;

  const expectAnswered = (answer: Record<string, any>) => expect(["COMPLETED", 200]).toContain(answer.status);
  /** The caller learns that nothing ran: 403 at once, or a FAILED session. */
  const expectRefused = (answer: Record<string, any>) => {
    if (answer.status === 403) expect(JSON.stringify(answer.body)).toContain(DENIED);
    else expect(answer).toMatchObject({ status: "FAILED", findings: null });
  };

  it.each(routes)("%s: the allowed model runs, every call capped at the rule's effort", async (_name, route) => {
    const s = await setup();
    s.policy({ maxEffort: "medium" });
    expectAnswered(await route.run(s, s.companyId));
    expect(wire.calls).toEqual(Array(route.calls).fill({ model: GOOD.model, effort: "medium" }));
  }, 30_000);

  it.each(routes)("%s: a model outside the rule never reaches the wire", async (_name, route) => {
    const s = await setup([OTHER]);
    s.policy();
    expectRefused(await route.run(s, s.companyId, OTHER));
    expect(wire.calls).toEqual([]);
  }, 30_000);

  it.each(routes)("%s: a company of the tenant without a rule is refused, although the caller is its member", async (_name, route) => {
    const s = await setup();
    s.policy();
    expectRefused(await route.run(s, await s.company(true)));
    expect(wire.calls).toEqual([]);
  }, 30_000);

  it.each(routes)("%s: a malformed or empty policy value refuses everything", async (_name, route) => {
    const s = await setup();
    for (const value of ["", "[]", "{", JSON.stringify([{ tenantId: s.tenantId, companyId: s.companyId }])]) {
      vi.stubEnv("TEAM_MODEL_POLICIES", value);
      expectRefused(await route.run(s, s.companyId));
    }
    expect(wire.calls).toEqual([]);
  }, 30_000);

  it.each(routes)("%s: unset, or with rules of another tenant only, nothing changes", async (_name, route) => {
    const s = await setup([OTHER]);
    for (const value of [undefined, JSON.stringify([{ tenantId: randomUUID(), companyId: s.companyId, allowed: [GOOD], maxEffort: "low" }])]) {
      vi.stubEnv("TEAM_MODEL_POLICIES", value);
      wire.calls = [];
      expectAnswered(await route.run(s, s.companyId, OTHER));
      expect(wire.calls).toEqual(Array(route.calls).fill({ model: OTHER.model }));
    }
  }, 30_000);

  it("compare: the allowed candidate answers, the other one is a recorded failure and never dialled", async () => {
    const s = await setup([GOOD, OTHER]);
    s.policy();
    const row = await s.session("/compare", { companyId: s.companyId, query: QUERY });
    expect(row.status).toBe("COMPLETED");
    expect(row.findings.multiModel.perModel).toMatchObject([GOOD]);
    expect(row.findings.multiModel.failed).toMatchObject([{ ...OTHER, error: "Candidate model call failed" }]);
    expect(new Set(wire.calls.map(c => c.model))).toEqual(new Set([GOOD.model]));
  }, 30_000);

  it("debate: two models answer, debate and are judged under the rule; access lost in the debate stops the judge", async () => {
    const s = await setup([OTHER, HIGHER]);
    s.policy({ allowed: [OTHER, HIGHER] });
    const row = await s.session("/compare", { companyId: s.companyId, query: QUERY, debateRounds: 1 });
    expect(row.findings.multiModel).toMatchObject({ debateRoundsRun: 1 });
    expect(wire.calls).toHaveLength(5);
    wire.calls = [];
    // the third call is the first one of the debate round
    wire.during = async n => { if (n === 3) await s.removeMember(); };
    const { body } = await s.post("/compare", { companyId: s.companyId, query: QUERY, debateRounds: 1 });
    const lost = await vi.waitFor(async () => {
      const r = await db.webResearchSession.findUniqueOrThrow({ where: { id: body.id } });
      expect(r.status).toBe("COMPLETED");
      return r;
    }, { timeout: 15_000, interval: 50 });
    expect((lost.findings as any).multiModel).toMatchObject({ synthesisStatus: "unavailable" });
    // the other debate call may already be on the wire
    expect(wire.calls.length).toBeGreaterThanOrEqual(3);
    expect(wire.calls.length).toBeLessThanOrEqual(4);
  }, 30_000);

  it("research: the last summary after a round without an answer runs capped too", async () => {
    const s = await setup();
    s.policy({ maxEffort: "medium" });
    wire.followUp = true;
    expectAnswered(await s.session("/", { companyId: s.companyId, query: QUERY, maxRounds: 1 }));
    expect(wire.calls).toEqual(Array(2).fill({ model: GOOD.model, effort: "medium" }));
  }, 30_000);

  it("a rule's effort on a model that takes none is refused with 403", async () => {
    const s = await setup([OTHER]);
    s.policy({ allowed: [OTHER], maxEffort: "medium" });
    const answer = await s.post("/cascade", { companyId: s.companyId, prompt: QUERY });
    expect(answer.status).toBe(403);
    expectRefused(answer);
    expect(wire.calls).toEqual([]);
  }, 30_000);

  it("research: a refused default model does not fail over to an allowed one behind it", async () => {
    const s = await setup([OTHER, GOOD]);
    await db.userAIConfig.updateMany({ where: { tenantId: s.tenantId, provider: GOOD.provider }, data: { fallbackOrder: 1 } });
    s.policy();
    expectRefused(await s.session("/", { companyId: s.companyId, query: QUERY }));
    expect(wire.calls).toEqual([]);
  }, 30_000);

  describe.each(["removeMember", "demote"] as const)("access lost while a call is on the wire (%s)", (loss) => {
    const loseAtFirst = (s: Setup) => { wire.during = async n => { if (n === 1) await s[loss](); }; };

    it("research with multiModel: the paid findings stay, no further model is asked", async () => {
      const s = await setup();
      s.policy();
      loseAtFirst(s);
      const { status, body } = await s.post("/", { companyId: s.companyId, query: QUERY, multiModel: true });
      expect(status).toBe(201);
      const row = await vi.waitFor(async () => {
        const r = await db.webResearchSession.findUniqueOrThrow({ where: { id: body.id } });
        expect(r.status).toBe("COMPLETED");
        return r;
      }, { timeout: 15_000, interval: 50 });
      expect(row.findings).toEqual({ summary: "found", claims: [] });
      expect(wire.calls).toHaveLength(1);
    }, 30_000);

    it("compare: the synthesis is refused", async () => {
      const s = await setup();
      s.policy();
      loseAtFirst(s);
      const { body } = await s.post("/compare", { companyId: s.companyId, query: QUERY });
      const row = await vi.waitFor(async () => {
        const r = await db.webResearchSession.findUniqueOrThrow({ where: { id: body.id } });
        expect(r.status).toBe("COMPLETED");
        return r;
      }, { timeout: 15_000, interval: 50 });
      expect((row.findings as any).multiModel).toMatchObject({ synthesisStatus: "unavailable", finalAnswer: expect.stringContaining("synthetic answer") });
      expect(wire.calls).toHaveLength(1);
    }, 30_000);

    it("cascade: the second model is refused", async () => {
      const s = await setup([OTHER, HIGHER]);
      s.policy({ allowed: [OTHER, HIGHER] });
      const ask = () => s.post("/cascade", { companyId: s.companyId, prompt: QUERY, secondOpinion: true });
      expectAnswered(await ask());
      expect(wire.calls).toEqual([{ model: OTHER.model }, { model: HIGHER.model }]);
      wire.calls = [];
      loseAtFirst(s);
      expectRefused(await ask());
      expect(wire.calls).toEqual([{ model: OTHER.model }]);
    }, 30_000);
  });

  it.each(["/cascade", "/cascade/selected"])("%s: no company, one without the caller, or one of another tenant is refused", async (path) => {
    const s = await setup();
    const foreign = await setup();
    const closed = await s.company(false);
    s.policy({}, { tenantId: s.tenantId, companyId: closed, allowed: [GOOD] }, { tenantId: foreign.tenantId, companyId: foreign.companyId, allowed: [GOOD] });
    const body = { prompt: QUERY, ...(path === "/cascade/selected" ? { selection: GOOD } : {}) };
    for (const companyId of [undefined, closed, foreign.companyId]) {
      expectRefused(await s.post(path, { ...body, companyId }));
    }
    expect(wire.calls).toEqual([]);
    expectAnswered(await s.post(path, { ...body, companyId: s.companyId }));
  }, 30_000);

  it.each(["/", "/compare"])("%s: a company without the caller, or of another tenant, is not found and starts no session", async (path) => {
    const s = await setup();
    const foreign = await setup();
    s.policy({}, { tenantId: foreign.tenantId, companyId: foreign.companyId, allowed: [GOOD] });
    for (const companyId of [await s.company(false), foreign.companyId]) {
      expect((await s.post(path, { companyId, query: QUERY })).status).toBe(404);
    }
    expect(await db.webResearchSession.count({ where: { tenantId: { in: [s.tenantId, foreign.tenantId] } } })).toBe(0);
    expect(wire.calls).toEqual([]);
  }, 30_000);
});
