/** BRA-532 (SOH-11). Trusted selection grant and authenticated bridge, synthetic only. */
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../../../middleware/error";
import { runWithTenant } from "../../../lib/tenant-context";

const key = randomBytes(32).toString("hex");
const db = vi.hoisted(() => ({ user: { findFirst: vi.fn() } }));
const member = vi.hoisted(() => ({ rows: new Map<string, string>(), archived: new Set<string>() }));
vi.mock("../../../config/env", () => ({ env: { JWT_SECRET: key, AUTH_COOKIE_MODE: false } }));
vi.mock("../../../lib/db", () => ({
  prisma: db,
  tenantTx: async (fn: (tx: unknown) => unknown) => fn({
    company: { findFirst: async ({ where }: { where: { id: string } }) => member.archived.has(where.id) ? null : { id: where.id } },
  }),
}));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../access", () => ({
  lockMembership: async (_tx: unknown, a: { tenantId: string; userId: string }, companyId: string) => {
    const v = member.rows.get(`${a.tenantId}/${a.userId}/${companyId}`);
    if (!v) throw new Error("Memory item not found");
    return { membershipId: "m", role: "OWNER", tenantRole: "ADMIN", authorityVersion: v };
  },
}));

const { createKnowledgeSelection } = await import("../knowledge-selection");
const { knowledgeSelectionRouter } = await import("../knowledge-selection-router");

const own = { tenantId: "tenant-A", userId: "user-A" };
const actor = { ...own, companyId: "co-A" };
const join = (a = actor, v = "1") => member.rows.set(`${a.tenantId}/${a.userId}/${a.companyId}`, v);
const source = (text = "intro\nsynthetic fact") => {
  const controller = new AbortController();
  return { controller, signal: controller.signal, read: vi.fn(async () => text) };
};

let selection = createKnowledgeSelection();
let router = knowledgeSelectionRouter(selection);
let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), (req, res, next) => router(req, res, next), errorHandler);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(() => {
  vi.stubEnv("KNOWLEDGE_SELECTION", "true");
  member.rows.clear();
  member.archived.clear();
  join();
  selection = createKnowledgeSelection();
  router = knowledgeSelectionRouter(selection);
  db.user.findFirst.mockClear();
  db.user.findFirst.mockResolvedValue({ id: own.userId, tenantId: own.tenantId, role: "MEMBER" });
});

const headersFor = (who = own) => ({
  Authorization: `Bearer ${jwt.sign({ ...who, role: "MEMBER" }, key)}`, "Content-Type": "application/json",
});
const call = (method: string, path: string, body?: object, who = own) =>
  fetch(`${base}${path}`, { method, headers: headersFor(who), body: body && JSON.stringify(body) });
const grant = (a = actor, s = source()) => runWithTenant(a.tenantId, () => selection.issueGrant(a, s));

describe("knowledge selection bridge", () => {
  it("is off by default and refuses before authentication", async () => {
    vi.stubEnv("KNOWLEDGE_SELECTION", "");
    expect(await grant()).toBeNull();
    expect((await fetch(`${base}/knowledge/selections`, { method: "POST" })).status).toBe(404);
    const off = await fetch(`${base}/knowledge/selections`, {
      method: "POST", headers: headersFor(), body: JSON.stringify({ companyId: "co-A", grant: "x".repeat(43) }),
    });
    expect(off.status).toBe(404);
    expect(db.user.findFirst).not.toHaveBeenCalled();
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    // An HTTP request while OFF purges the registry even if nothing else runs.
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const g = (await grant())!;
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: g })))!;
    const pending = (await grant())!;
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    expect((await fetch(`${base}/knowledge/selections`, { method: "POST" })).status).toBe(404);
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: pending }))).toBeNull();
    expect((await fetch(`${base}/knowledge/selections`, { method: "POST" })).status).toBe(401);
  });

  it("destroys every grant and selection when the flag is turned off", async () => {
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const pending = (await grant())!;
    const g = (await grant())!;
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: g })))!;
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).not.toBeNull();
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    expect(await run(() => selection.list(own, "co-A"))).toEqual([]);
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: pending }))).toBeNull();
    expect(await run(() => selection.list(own, "co-A"))).toEqual([]);
  });

  it("frees the cap when a binding dies from a content change or a closed source", async () => {
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const docs = Array.from({ length: 4 }, () => source());
    const ids: string[] = [];
    for (const d of docs) {
      const g = (await grant(actor, d))!;
      ids.push((await run(() => selection.select(own, { companyId: "co-A", grant: g })))!.documentId);
    }
    const blocked = (await grant())!;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: blocked }))).toBeNull();
    // Content change: the binding revokes itself and the registry drops it.
    docs[0].read.mockResolvedValue("edited");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId: ids[0], query: "fact" }))).toBeNull();
    // A blank query is refused without touching the selection.
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId: ids[2], query: "  " }))).toBeNull();
    // A plain miss keeps the selection.
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId: ids[2], query: "absent" }))).toBeNull();
    // Closed source: swept.
    docs[1].controller.abort();
    expect((await run(() => selection.list(own, "co-A"))).map(x => x.documentId)).toEqual([ids[2], ids[3]]);
    const next = (await grant())!;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: next }))).not.toBeNull();
  });

  it("does not drop a selection on a call from a foreign tenant context", async () => {
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const g = (await grant())!;
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: g })))!;
    expect(await runWithTenant("tenant-B", () => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    expect(await run(() => selection.list(own, "co-A"))).toEqual([{ documentId }]);
  });

  it("limits each user locally even when the shared limiter is unavailable", async () => {
    const path = `/knowledge/selections/${randomUUID()}/answer`;
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await call("POST", path, { companyId: "co-A", query: "q" })).status);
    expect(statuses.slice(0, 30).every(x => x === 404)).toBe(true);
    expect(statuses[30]).toBe(429);
  });

  it("selects once with a host grant, answers with a citation and revokes", async () => {
    const doc = source();
    const token = (await grant(actor, doc))!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const selected = await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token });
    expect(selected.status).toBe(201);
    expect(selected.headers.get("cache-control")).toBe("private, no-store");
    const { documentId } = await selected.json();
    // Single use.
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token })).status).toBe(404);
    const answered = await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact" });
    expect(await answered.json()).toEqual({ text: "synthetic fact", citation: { documentId, line: 2 } });
    expect((await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "absent" })).status).toBe(404);
    expect((await call("DELETE", `/knowledge/selections/${documentId}`)).status).toBe(204);
    expect(await runWithTenant(own.tenantId, () => selection.list(own, "co-A"))).toEqual([]);
    doc.read.mockClear();
    expect((await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact" })).status).toBe(404);
    expect(doc.read).not.toHaveBeenCalled();
  });

  it("never takes identity from the body or another user's grant or selection", async () => {
    const other = { tenantId: "tenant-A", userId: "user-B" };
    join({ ...other, companyId: "co-A" });
    const token = (await grant())!;
    // Another authenticated user cannot redeem it, and the attempt consumes it.
    db.user.findFirst.mockResolvedValue({ id: other.userId, tenantId: other.tenantId, role: "MEMBER" });
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token }, other)).status).toBe(404);
    db.user.findFirst.mockResolvedValue({ id: own.userId, tenantId: own.tenantId, role: "MEMBER" });
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token })).status).toBe(404);
    // Extra identity fields are rejected outright.
    const fresh = (await grant())!;
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: fresh, userId: "user-B" })).status).toBe(404);
    // Company mismatch against the grant.
    join({ ...actor, companyId: "co-B" });
    const t2 = (await grant())!;
    expect((await call("POST", "/knowledge/selections", { companyId: "co-B", grant: t2 })).status).toBe(404);
    const t3 = (await grant())!;
    const { documentId } = await (await call("POST", "/knowledge/selections", { companyId: "co-A", grant: t3 })).json();
    db.user.findFirst.mockResolvedValue({ id: other.userId, tenantId: other.tenantId, role: "MEMBER" });
    expect((await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact" }, other)).status).toBe(404);
    expect((await call("DELETE", `/knowledge/selections/${documentId}`, undefined, other)).status).toBe(404);
    expect(await runWithTenant(own.tenantId, () => selection.list(own, "co-A"))).toEqual([{ documentId }]);
    expect(await runWithTenant(own.tenantId, () => selection.list(other, "co-A"))).toEqual([]);
  });

  it("refuses a grant when membership changed between pick and select", async () => {
    const token = (await grant())!;
    join(actor, "2");
    expect(await runWithTenant(own.tenantId, () => selection.select(own, { companyId: "co-A", grant: token }))).toBeNull();
    const t2 = (await grant())!;
    member.rows.clear();
    expect(await runWithTenant(own.tenantId, () => selection.select(own, { companyId: "co-A", grant: t2 }))).toBeNull();
    expect(await grant()).toBeNull();
  });

  it("drops a selection once membership changes or is removed", async () => {
    const doc = source();
    const token = (await grant(actor, doc))!;
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: token })))!;
    const ask = () => run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }));
    expect(await ask()).not.toBeNull();
    join(actor, "2");
    expect(await ask()).toBeNull();
    expect(await run(() => selection.list(own, "co-A"))).toEqual([]);
    // Restoring the old version does not revive it.
    join(actor, "1");
    expect(await ask()).toBeNull();
  });

  it("expires grants and selections, caps per user and honours revokeMember", async () => {
    let t = 0;
    selection = createKnowledgeSelection({ now: () => t });
    router = knowledgeSelectionRouter(selection);
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const early = (await grant())!;
    t = 59_999;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: early }))).not.toBeNull();
    expect(selection.revokeMember(own)).toBe(1);
    t = 0;
    const late = (await grant())!;
    t = 60_000;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: late }))).toBeNull();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const g = (await grant())!;
      ids.push((await run(() => selection.select(own, { companyId: "co-A", grant: g })))!.documentId);
    }
    const fifth = (await grant())!;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: fifth }))).toBeNull();
    // revokeMember drops pending grants too, scoped to one company.
    join({ ...actor, companyId: "co-B" });
    expect(await runWithTenant(own.tenantId, () => selection.issueGrant({ ...actor, companyId: "co-B" }, source()))).not.toBeNull();
    expect(selection.revokeMember(own, "co-A")).toBe(4);
    expect(await run(() => selection.list(own, "co-A"))).toEqual([]);
    expect(selection.revokeMember(own)).toBe(1);
    const g = (await grant())!;
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: g })))!;
    t += 30 * 60_000;
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    // Pending grants are capped too.
    for (let i = 0; i < 4; i++) expect(await grant()).not.toBeNull();
    expect(await grant()).toBeNull();
  });

  it("refuses an aborted source, a foreign tenant context and a disabled flag at answer time", async () => {
    const aborted = source();
    aborted.controller.abort();
    expect(await grant(actor, aborted)).toBeNull();
    expect(await runWithTenant("tenant-B", () => selection.issueGrant(actor, source()))).toBeNull();
    const token = (await grant())!;
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: token })))!;
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId: randomUUID(), query: "fact" }))).toBeNull();
  });

  describe("finds the line a question asks about", () => {
    const text = [
      "Project Aurora notes",
      "The launch budget is 4200 credits.",
      "Delivery date: 14 March.",
      "Toplantı salonu ikinci kattadır.",
      "IŞIKLAR saat 18:00'de kapanır.",
      "Bütçe tutarı 900 birimdir.",
      "Die Straße ist am Montag gesperrt.",
      "El presupuesto anual es de 300.",
      "La réunion commence à midi.",
      "الميزانية السنوية 500",
      "Бюджет проекта равен 700.",
      "项目预算为八百。",
      "会議室は三階にあります。",
      "예산은 600 입니다.",
    ].join("\n");
    const ask = async (query: string, content = text) => {
      const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
      const g = (await grant(actor, source(content)))!;
      const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: g })))!;
      return run(() => selection.answer(own, { companyId: "co-A", documentId, query }));
    };

    it.each([
      ["launch budget", 2],
      ["LAUNCH BUDGET", 2],
      ["What is the launch budget?", 2],
      ["Could you tell me the budget for the launch, please?", 2],
      ["when is the delivery date", 3],
      ["Toplantı salonu nerede?", 4],
      ["toplantının salonu hangi katta", 4],
      ["ışıklar ne zaman kapanıyor?", 5],
      ["Bütçe ne kadar?", 6],
      ["Ist die STRASSE gesperrt?", 7],
      ["¿Cuál es el presupuesto anual?", 8],
      ["À quelle heure commence la reunion ?", 9],
      ["ما هي الميزانية السنوية؟", 10],
      ["Какой бюджет у проекта?", 11],
      ["项目的预算是多少？", 12],
      ["会議室はどこですか？", 13],
      ["예산이 얼마인가요?", 14],
    ])("%s", async (query, line) => {
      expect((await ask(query))?.citation.line).toBe(line);
    });

    it.each([
      "What is the weather today?",
      "Who is the director of the company?",
      "What is it?",
      "Is the warehouse budget approved by finance?",
      "Hava bugün nasıl?",
      "¿Quién es el director?",
      "今天天气怎么样？",
      "?!",
      "4201",
    ])("finds nothing for: %s", async query => {
      expect(await ask(query)).toBeNull();
    });

    const lease = [
      "The lease of the office ends on 31 March 2027.",
      "Rent: 900 a month.",
      "Office of Ms O'Brien: second floor.",
      "Launch party on Friday.",
      "Budget 2026: 300.",
      "Kira bedeli 450 birimdir.",
      "Ankara'daki ofis 12 kişiliktir.",
      "Kurs salı günü başlar.",
      "Die Miete beträgt 700.",
      "Adresse : 5 rue Verte.",
      "Contratto dell'anno 2025.",
      "El alquiler es de 800.",
      "Аренда 650 в месяц.",
      "租金为七百。",
      "家賃は八万円。",
      "임대료는 500 입니다.",
    ].join("\n");

    it.each([
      "launch budget",
      "What is the launch budget?",
      "budget 2027",
      "Is the office heated?",
      "rent deposit",
      "Kira sözleşmesi nerede?",
      "Ankara bütçesi ne kadar?",
      "Kurs ücreti ne kadar?",
      "Wie hoch ist die Kaution der Miete?",
      "¿Cuál es la fianza del alquiler?",
      "Где договор аренды?",
      "租金押金是多少？",
    ])("one word of two is no answer: %s", async query => {
      expect(await ask(query, lease)).toBeNull();
    });

    it.each([
      ["office lease", 1],
      ["When does the lease end?", 1],
      ["How long is the lease?", 1],
      ["What's the rent?", 2],
      ["How much is the rent?", 2],
      ["I don't know the rent, what’s it?", 2],
      ["Where is O’Brien's office?", 3],
      ["What day is the party?", 4],
      ["Which year is the budget for?", 5],
      ["Kira ne kadar?", 6],
      ["Ankara'da ofis var mı?", 7],
      ["Kurs hangi gün başlıyor?", 8],
      ["Kurs ne zaman başlayacak?", 8],
      ["Wie hoch ist die Miete?", 9],
      ["Quelle est l'adresse, s'il vous plaît ?", 10],
      ["Qual è il contratto dell’anno?", 11],
      ["¿Cuánto es el alquiler, por favor?", 12],
      ["Какова аренда?", 13],
      ["请问租金是多少？", 14],
      ["家賃はいくらですか？教えてください", 15],
      ["임대료는 얼마인가요?", 16],
    ])("the words around the subject do not count: %s", async (query, line) => {
      expect((await ask(query, lease))?.citation.line).toBe(line);
    });

    it("two words are no answer to a question of five", async () => {
      expect(await ask("Is the deposit for the office lease insured and refundable?", lease)).toBeNull();
    });

    it("another tense is the same word, a word that only looks like it is not", async () => {
      const content = "The hangar door is green.\nBanka yazar.\nKapı kapandı.";
      expect(await ask("hanger door", content)).toBeNull();
      expect((await ask("Kapı ne zaman kapanacak?", content))?.citation.line).toBe(3);
      expect(await ask("Banka kapanacak mı?", content)).toBeNull();
    });

    it("prefers the typed words as written, then the line that shares most words", async () => {
      const content = "budget draft\nTravel budget\nTravel budget approval date";
      expect((await ask("Travel budget", content))?.citation.line).toBe(2);
      expect((await ask("approval date of the travel budget", content))?.citation.line).toBe(3);
    });
  });
});
