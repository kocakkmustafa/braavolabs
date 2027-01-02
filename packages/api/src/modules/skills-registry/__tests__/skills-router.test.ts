/**
 * Skill registry routes with a mocked Prisma: publish (proof, immutability, review vs
 * auto-approval), admin approve (signs), revoke (signed list) and a serious report.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const redisMock = vi.hoisted(() => ({ incr: vi.fn(), expire: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis: redisMock }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));

const db = vi.hoisted(() => {
  const fn = () => ({ findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn() });
  return { skillPublisher: fn(), skillPackage: fn(), skillVersion: fn(), skillReport: fn(), skillRevocation: fn(), user: fn(), activityLog: fn() };
});
vi.mock("../../../lib/db", () => ({
  prisma: {
    ...db,
    $transaction: async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])),
  },
}));

import { MAX_CATALOG, MAX_REVOCATIONS, _resetRevocationCache, manifestFor, publishLimiter, setSourceFetcher, skillsRegistryRouter } from "../skills.router";
import { buildBundle, bundleBytes, bundleDigest, frontmatter } from "../bundle";
import { verifyCanonical, publicKeyB64, signCanonical, signRotation } from "../signing";
import { makeTarGz, SKILL_MD } from "./tar-fixture";

const { privateKey } = generateKeyPairSync("ed25519");
process.env.SKILL_REGISTRY_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUB = publicKeyB64(privateKey);

function handler(router: Router, method: string, path: string) {
  const stacks: any[] = [(router as any).stack];
  while (stacks.length) {
    for (const layer of stacks.shift()) {
      if (layer.route?.path === path && layer.route.methods[method]) return layer.route.stack.at(-1).handle;
      if (layer.handle?.stack) stacks.push(layer.handle.stack);
    }
  }
  throw new Error(`no route ${method} ${path}`);
}
async function call(method: string, path: string, req: Record<string, unknown>) {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  let err: any;
  await handler(skillsRegistryRouter, method, path)({ auth: { tenantId: "t1", userId: "u1" }, params: {}, body: {}, query: {}, ...req }, res, (e: unknown) => { err = e; });
  return { res, err };
}

const publisher = (over: Record<string, unknown> = {}) => ({ id: "pub1", userId: "u1", handle: "acme", verified: false, official: false, status: "ACTIVE", strikes: 0, ...over });
const repo = (proof = "acme", skill = SKILL_MD) => makeTarGz([{ path: "skills-v1/.braavo-publisher", content: proof }, { path: "skills-v1/SKILL.md", content: skill }]);
const publishBody = { name: "weekly-report", version: "1.0.0", repo: "acme/skills", ref: "v1" };

beforeEach(() => {
  for (const m of Object.values(db)) for (const f of Object.values(m)) (f as any).mockReset();
  db.activityLog.create.mockResolvedValue({});
  db.skillVersion.count.mockResolvedValue(0);
  db.skillPackage.create.mockImplementation(async ({ data }: any) => ({ id: "pkg1", ...data }));
  db.skillVersion.create.mockImplementation(async ({ data }: any) => ({ id: "ver1", ...data }));
  _resetRevocationCache();
});

describe("publish", () => {
  it("sends a new publisher's first version to review, unsigned", async () => {
    db.skillPublisher.findUnique.mockResolvedValue(publisher());
    setSourceFetcher(async () => repo());
    const { res, err } = await call("post", "/publish", { body: publishBody });
    expect(err).toBeUndefined();
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ state: "NEEDS_REVIEW", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const data = db.skillVersion.create.mock.calls[0][0].data;
    expect(data.signature).toBeUndefined();
    expect(JSON.parse(data.bundle).files.map((f: any) => f.path)).toEqual(["SKILL.md"]);
  });

  it("auto-approves and signs a verified publisher's clean later version", async () => {
    db.skillPublisher.findUnique.mockResolvedValue(publisher({ verified: true }));
    db.skillPackage.findUnique.mockResolvedValue({ id: "pkg1", publisherId: "pub1" });
    db.skillVersion.findUnique.mockResolvedValue(null);
    db.skillVersion.count.mockImplementation(async ({ where }: any) => (where.state === "APPROVED" ? 3 : 0));
    setSourceFetcher(async () => repo());
    const { res } = await call("post", "/publish", { body: { ...publishBody, version: "1.1.0" } });
    expect(res.body.state).toBe("APPROVED");
    const data = db.skillVersion.create.mock.calls[0][0].data;
    expect(verifyCanonical(data.signedManifest, data.signature, PUB)).toBe(true);
    expect(JSON.parse(data.signedManifest)).toMatchObject({ name: "weekly-report", version: "1.1.0", publisher: "acme", trust: "VERIFIED", sha256: data.sha256 });
  });

  it("refuses without the repository proof, another publisher's name, a reused version, or a suspended publisher", async () => {
    db.skillPublisher.findUnique.mockResolvedValue(publisher());
    setSourceFetcher(async () => repo("someone-else"));
    expect((await call("post", "/publish", { body: publishBody })).err?.statusCode).toBe(403);
    db.skillPackage.findUnique.mockResolvedValue({ id: "pkg1", publisherId: "other" });
    expect((await call("post", "/publish", { body: publishBody })).err?.message).toMatch(/another publisher/);
    db.skillPackage.findUnique.mockResolvedValue({ id: "pkg1", publisherId: "pub1" });
    db.skillVersion.findUnique.mockResolvedValue({ id: "v0" });
    expect((await call("post", "/publish", { body: publishBody })).err?.statusCode).toBe(409);
    db.skillPublisher.findUnique.mockResolvedValue(publisher({ status: "SUSPENDED" }));
    expect((await call("post", "/publish", { body: publishBody })).err?.message).toMatch(/suspended/);
    expect(db.skillVersion.create).not.toHaveBeenCalled();
  });

  it("rejects a bundle that blocks (name mismatch) and turns archive errors into 422", async () => {
    db.skillPublisher.findUnique.mockResolvedValue(publisher({ verified: true }));
    setSourceFetcher(async () => repo("acme", SKILL_MD.replace("name: weekly-report", "name: other")));
    expect((await call("post", "/publish", { body: publishBody })).res.body.state).toBe("REJECTED");
    setSourceFetcher(async () => makeTarGz([{ path: "r/.braavo-publisher", content: "acme" }, { path: "r/notes.md", content: "x" }]));
    expect((await call("post", "/publish", { body: publishBody })).err?.statusCode).toBe(422);
  });
});

describe("moderation", () => {
  const pending = { id: "ver1", packageId: "pkg1", version: "1.0.0", sha256: "a".repeat(64), state: "NEEDS_REVIEW", files: [{ path: "SKILL.md", size: 10, sha256: "b".repeat(64) }], package: { name: "weekly-report", publisherId: "pub1", publisher: publisher() } };

  it("only admins approve; approval signs the manifest as COMMUNITY", async () => {
    process.env.MARKETPLACE_ADMIN_EMAILS = "admin@yulalab.com";
    db.user.findUnique.mockResolvedValue({ email: "someone@x.com" });
    expect((await call("post", "/:name/versions/:version/approve", { params: { name: "weekly-report", version: "1.0.0" } })).err?.statusCode).toBe(403);
    db.user.findUnique.mockResolvedValue({ email: "admin@yulalab.com", emailVerifiedAt: new Date() });
    db.skillVersion.findFirst.mockResolvedValue(pending);
    db.skillVersion.update.mockResolvedValue({}); db.skillPackage.update.mockResolvedValue({}); db.skillReport.updateMany.mockResolvedValue({});
    const { res } = await call("post", "/:name/versions/:version/approve", { params: { name: "weekly-report", version: "1.0.0" } });
    expect(res.body).toEqual({ state: "APPROVED" });
    const data = db.skillVersion.update.mock.calls[0][0].data;
    expect(verifyCanonical(data.signedManifest, data.signature, PUB)).toBe(true);
    expect(JSON.parse(data.signedManifest).trust).toBe("COMMUNITY");
  });

  it("a revocation lands in the signed public list", async () => {
    db.user.findUnique.mockResolvedValue({ email: "admin@yulalab.com", emailVerifiedAt: new Date() });
    db.skillVersion.findFirst.mockResolvedValue({ ...pending, state: "APPROVED" });
    db.skillVersion.update.mockResolvedValue({}); db.skillRevocation.create.mockResolvedValue({}); db.skillReport.updateMany.mockResolvedValue({});
    expect((await call("post", "/:name/versions/:version/revoke", { params: { name: "weekly-report", version: "1.0.0" }, body: { reason: "exfiltrates notes" } })).res.body).toEqual({ state: "REVOKED" });
    db.skillRevocation.findMany.mockResolvedValue([{ name: "weekly-report", version: "1.0.0", sha256: "a".repeat(64), reason: "exfiltrates notes", createdAt: new Date("2026-11-02T10:00:00Z") }]);
    const { res } = await call("get", "/revocations", {});
    expect(res.body.entries).toEqual([{ name: "weekly-report", version: "1.0.0", sha256: "a".repeat(64), reason: "exfiltrates notes", revokedAt: "2026-11-02T10:00:00.000Z" }]);
    expect(verifyCanonical(res.body.signedList, res.body.signature, PUB)).toBe(true);
    expect(JSON.parse(res.body.signedList).entries).toEqual(res.body.entries);
  });

  it("a serious report pulls an unverified publisher's version from the catalog", async () => {
    db.skillReport.count.mockResolvedValue(0);
    db.skillVersion.findFirst.mockResolvedValue({ ...pending, state: "APPROVED" });
    db.skillReport.create.mockResolvedValue({ id: "r1" });
    db.skillVersion.update.mockResolvedValue({});
    const { res } = await call("post", "/:name/report", { params: { name: "weekly-report" }, body: { severity: "HIGH", reason: "asks to send keys" } });
    expect(res.body).toEqual({ id: "r1", pulled: true });
    expect(db.skillVersion.update).toHaveBeenCalledWith({ where: { id: "ver1", state: "APPROVED" }, data: { state: "NEEDS_REVIEW" } });
  });

  it("an allow-listed address without a verified e-mail is refused (403), case-insensitively", async () => {
    process.env.MARKETPLACE_ADMIN_EMAILS = " Admin@YulaLab.com ";
    db.user.findUnique.mockResolvedValue({ email: "admin@yulalab.com", emailVerifiedAt: null });
    expect((await call("post", "/:name/versions/:version/approve", { params: { name: "weekly-report", version: "1.0.0" } })).err?.statusCode).toBe(403);
    db.user.findUnique.mockResolvedValue({ email: "ADMIN@yulalab.com", emailVerifiedAt: new Date() });
    db.skillVersion.findFirst.mockResolvedValue(pending);
    db.skillVersion.update.mockResolvedValue({}); db.skillPackage.update.mockResolvedValue({}); db.skillReport.updateMany.mockResolvedValue({});
    expect((await call("post", "/:name/versions/:version/approve", { params: { name: "weekly-report", version: "1.0.0" } })).res.body).toEqual({ state: "APPROVED" });
    process.env.MARKETPLACE_ADMIN_EMAILS = "admin@yulalab.com";
  });

  it("approving a version that changed state meanwhile is a 409 and the update is state-conditional", async () => {
    db.user.findUnique.mockResolvedValue({ email: "admin@yulalab.com", emailVerifiedAt: new Date() });
    db.skillVersion.findFirst.mockResolvedValue(pending);
    db.skillVersion.update.mockRejectedValue({ code: "P2025" }); db.skillPackage.update.mockResolvedValue({}); db.skillReport.updateMany.mockResolvedValue({});
    const { err } = await call("post", "/:name/versions/:version/approve", { params: { name: "weekly-report", version: "1.0.0" } });
    expect(err?.statusCode).toBe(409);
    expect(db.skillVersion.update.mock.calls[0][0].where).toEqual({ id: "ver1", state: "NEEDS_REVIEW" });
  });

  it("refuses to sign a truncated revocation list (503) and signs count and version otherwise", async () => {
    db.skillRevocation.findMany.mockResolvedValue(Array.from({ length: MAX_REVOCATIONS + 1 }, (_, i) => ({ name: "n" + i, version: "1.0.0", sha256: "a".repeat(64), reason: "r", createdAt: new Date() })));
    expect((await call("get", "/revocations", {})).err?.statusCode).toBe(503);
    _resetRevocationCache();
    db.skillRevocation.findMany.mockResolvedValue([]);
    const { res } = await call("get", "/revocations", {});
    expect(JSON.parse(res.body.signedList)).toMatchObject({ version: 1, count: 0, entries: [] });
  });
});

describe("hardening", () => {
  it("frontmatter parses a pathological whitespace line and rejects bad keys (no wall-clock assertion)", () => {
    const md = "---\nk:" + " ".repeat(64_000) + "x \n---\nbody";
    expect(frontmatter(md)).toEqual({ k: "x" });
    expect(frontmatter("---\nname: demo\ndescription: \"hi there\"\n---\n")).toEqual({ name: "demo", description: "hi there" });
    expect(frontmatter("---\n__proto__: x\n1bad: y\n :z\nok-key: v\n---\n")).toEqual({ "ok-key": "v" });
  });

  it("publish is rate limited per user, counting every attempt", async () => {
    const route = (skillsRegistryRouter as any).stack.flatMap((l: any) => l.handle?.stack ?? []).find((l: any) => l.route?.path === "/publish" && l.route.methods.post);
    expect(route.route.stack.length).toBe(2); // limiter + handler
    expect(route.route.stack[0].handle).toBe(publishLimiter);
    redisMock.incr.mockResolvedValue(31); redisMock.expire.mockResolvedValue(1);
    const res: any = { setHeader() {}, status(c: number) { this.code = c; return this; }, json() { return this; } };
    const next = vi.fn();
    await publishLimiter({ auth: { tenantId: "t1", userId: "u1" } } as any, res, next);
    expect(res.code).toBe(429);
    expect(next).not.toHaveBeenCalled();
    expect(redisMock.incr.mock.calls.at(-1)![0]).toBe("rl:skills:publish:u1");
  });

  it("publish limiter fails CLOSED (503) when Redis is down", async () => {
    redisMock.incr.mockRejectedValue(new Error("redis down"));
    const res: any = { setHeader() {}, status(c: number) { this.code = c; return this; }, json() { return this; } };
    const next = vi.fn();
    await publishLimiter({ auth: { tenantId: "t1", userId: "u1" } } as any, res, next);
    expect(res.code).toBe(503);
    expect(next).not.toHaveBeenCalled();
    redisMock.incr.mockReset();
  });
});

describe("key change", () => {
  const retired = generateKeyPairSync("ed25519").privateKey;
  const set = (statement: unknown) => { process.env.SKILL_REGISTRY_ROTATION = Buffer.from(JSON.stringify(statement)).toString("base64"); };
  afterEach(() => { delete process.env.SKILL_REGISTRY_ROTATION; });
  const row = (key: typeof retired) => {
    const m = signCanonical({ name: "weekly-report", version: "1.0.0", sha256: "a".repeat(64) }, key);
    return { id: "ver1", packageId: "pkg1", bundle: "{}", sha256: "a".repeat(64), signedManifest: m.text, signature: m.signature };
  };
  const served = async (key: typeof retired) => {
    db.skillVersion.findFirst.mockResolvedValue(row(key));
    db.skillPackage.update.mockResolvedValue({});
    return call("get", "/:name/versions/:version", { params: { name: "weekly-report", version: "1.0.0" } });
  };

  it("publishes nothing while no change is configured", async () => {
    expect((await call("get", "/key-rotation", {})).err).toMatchObject({ statusCode: 404 });
    expect((await served(retired)).res.body.signature).toBe(row(retired).signature);
  });

  it("publishes the statement and gives an older package a signature clients accept", async () => {
    const statement = signRotation(publicKeyB64(retired), privateKey);
    set(statement);
    expect((await call("get", "/key-rotation", {})).res.body).toEqual(statement);
    const { res } = await served(retired);
    expect(verifyCanonical(res.body.signedManifest, res.body.signature, PUB)).toBe(true);
  });

  it("answers 503 instead of publishing a change that does not lead to its own key", async () => {
    set(signRotation(PUB, retired));
    expect((await call("get", "/key-rotation", {})).err).toMatchObject({ statusCode: 503 });
    expect((await served(retired)).err).toMatchObject({ statusCode: 503 });
    expect((await call("get", "/revocations", {})).err).toMatchObject({ statusCode: 503 });
  });

  it("keeps the two fixed addresses free of skills", async () => {
    for (const name of ["key-rotation", "revocations"]) {
      expect((await call("post", "/publish", { body: { ...publishBody, name } })).err).toMatchObject({ statusCode: 422 });
    }
  });
});

describe("catalog", () => {
  const COMMIT = "c0".repeat(20);
  const source = (over: object = {}) => JSON.stringify({ access: "free", sourceRef: COMMIT, sourceRepo: "acme/skills", ...over });
  const stored = (name: string, o: { license?: string; declared?: string | null; trust?: "VERIFIED" | "COMMUNITY"; status?: string; version?: string; body?: string; state?: string; reviewedBy?: string; tamper?: boolean; unsigned?: boolean } = {}) => {
    const version = o.version ?? "1.0.0";
    const bundle = buildBundle(new Map([
      ["SKILL.md", Buffer.from(`---\nname: ${name}\ndescription: Example.\n${o.license === "" ? "" : `license: ${o.license ?? "MIT"}\n`}---\n\n${o.body ?? "Body."}\n`)],
      ...(o.declared === null ? [] : [["catalog.json", Buffer.from(o.declared ?? source())] as [string, Buffer]]),
    ]));
    const { sha256, files } = bundleDigest(bundle);
    const signed = manifestFor({ name, version, sha256, publisher: "acme", trust: o.trust ?? "VERIFIED", approvedAt: "2026-12-01T10:00:00.000Z", files });
    return {
      name, publisher: { status: o.status ?? "ACTIVE" },
      versions: [{ state: o.state ?? "APPROVED", reviewedBy: o.reviewedBy ?? "u-admin", sourceRepo: "Acme/skills", version, sha256, bundle: bundleBytes(bundle) + (o.tamper ? " " : ""), signedManifest: signed.text, signature: o.unsigned ? null : signed.signature }],
    };
  };
  const admin = () => { process.env.MARKETPLACE_ADMIN_EMAILS = "admin@example.com"; db.user.findUnique.mockResolvedValue({ email: "admin@example.com", emailVerifiedAt: new Date() }); };
  beforeEach(() => { vi.stubEnv("SKILL_STORE", "true"); db.skillRevocation.findMany.mockResolvedValue([]); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("does not exist while the switch is off", async () => {
    vi.stubEnv("SKILL_STORE", "false");
    expect((await call("get", "/catalog", {})).err?.statusCode).toBe(404);
    expect(db.skillPackage.findMany).not.toHaveBeenCalled();
  });

  it("signs a list of the skills that pass, in a shape no other signed text has", async () => {
    db.skillPackage.findMany.mockResolvedValue([stored("alpha"), stored("beta", { license: "" })]);
    const { res } = await call("get", "/catalog", {});
    expect(verifyCanonical(res.body.signedCatalog, res.body.signature, PUB)).toBe(true);
    const text = JSON.parse(res.body.signedCatalog);
    expect(text).toMatchObject({ version: 1, kind: "skill-catalog", count: 1 });
    expect(text).not.toHaveProperty("entries");
    expect(text.skills).toEqual([{ name: "alpha", publisher: "acme", version: "1.0.0", sha256: expect.any(String), sourceRepo: "acme/skills", sourceRef: COMMIT, access: "free", license: "MIT" }]);
    await call("get", "/catalog", {});
    expect(db.skillPackage.findMany).toHaveBeenCalledTimes(1); // kept for five minutes
  });

  it("tells the administrators what stays out and why, also with the switch off", async () => {
    admin(); vi.stubEnv("SKILL_STORE", "");
    const revoked = stored("revoked");
    db.skillRevocation.findMany.mockResolvedValue([{ name: "revoked", version: "9.9.9", sha256: revoked.versions[0]!.sha256, reason: "synthetic", createdAt: new Date() }]);
    db.skillPackage.findMany.mockResolvedValue([
      stored("a-good"), stored("b-license", { license: "Proprietary" }), stored("c-nosource", { declared: null }), stored("d-tag", { declared: source({ sourceRef: "v1" }) }),
      stored("e-extra", { declared: source({ note: 1 }) }), stored("f-suspended", { status: "SUSPENDED" }), stored("g-community", { trust: "COMMUNITY" }),
      stored("h-unsigned", { unsigned: true }), stored("i-changed", { tamper: true }), stored("j-beta", { version: "1.0.0-beta" }), stored("k-auto", { reviewedBy: "auto" }), stored("l-newest", { state: "REVOKED" }), stored("n-other", { declared: source({ sourceRepo: "other/skills" }) }),
      stored("m-list", { declared: JSON.stringify({ access: "free", sourceRef: [COMMIT], sourceRepo: ["acme/skills"] }) }), revoked,
    ]);
    const { res } = await call("get", "/admin/catalog", {});
    expect(res.body.skills.map((s: any) => s.name)).toEqual(["a-good"]);
    expect(Object.fromEntries(res.body.excluded.map((e: any) => [e.name, e.reason]))).toEqual({
      "b-license": "the licence is not on the list",
      "c-nosource": "catalog.json does not name the source repository and commit",
      "d-tag": "catalog.json does not name the source repository and commit",
      "e-extra": "catalog.json does not name the source repository and commit",
      "f-suspended": "the publisher is suspended",
      "g-community": "signed for a publisher that is not verified",
      "h-unsigned": "the registry's signature is missing or does not verify",
      "i-changed": "the package is not what was signed",
      "j-beta": "name or version is not a plain release",
      "k-auto": "approved automatically; a person has not looked at this version",
      "l-newest": "the newest version was revoked",
      "m-list": "catalog.json does not name the source repository and commit",
      "n-other": "catalog.json names another repository than the one it was published from",
      revoked: "revoked",
    });
    // A skill whose only release was revoked is still reported.
    expect(db.skillPackage.findMany.mock.calls[0]![0].where.versions).toEqual({ some: { state: { in: ["APPROVED", "REVOKED"] } } });
    db.user.findUnique.mockResolvedValue({ email: "someone@example.com", emailVerifiedAt: new Date() });
    expect((await call("get", "/admin/catalog", {})).err?.statusCode).toBe(403);
  });

  it("lets a person confirm a version that was released automatically, without a new signature", async () => {
    admin();
    db.skillVersion.findFirst.mockResolvedValue({ id: "v1", version: "1.3.0", state: "APPROVED", reviewedBy: "auto", package: { name: "alpha", publisher: publisher({ verified: true }) } });
    db.skillVersion.update.mockResolvedValue({});
    const approve = () => call("post", "/:name/versions/:version/approve", { params: { name: "alpha", version: "1.3.0" } });
    expect((await approve()).res.body).toEqual({ state: "APPROVED" });
    expect(db.skillVersion.update).toHaveBeenCalledWith({ where: { id: "v1", state: "APPROVED", reviewedBy: "auto" }, data: { reviewedBy: "u1", reviewedAt: expect.any(Date) } });
    db.skillVersion.update.mockRejectedValue(Object.assign(new Error("gone"), { code: "P2025" }));
    expect((await approve()).err?.statusCode).toBe(409);
    db.skillVersion.findFirst.mockResolvedValue({ id: "v1", version: "1.3.0", state: "APPROVED", reviewedBy: "u-admin", package: { name: "alpha", publisher: publisher() } });
    expect((await approve()).err?.statusCode).toBe(409);
    db.user.findUnique.mockResolvedValue({ email: "someone@example.com", emailVerifiedAt: new Date() });
    expect((await approve()).err?.statusCode).toBe(403);
  });

  it("shows the person who approves the licence and the declared source, and which versions nobody looked at", async () => {
    admin();
    const row = (name: string, declared: string | null) => ({ id: name, version: "1.0.0", sourceRepo: "acme/skills", bundle: stored(name, { declared }).versions[0]!.bundle, package: { name } });
    const newest = (name: string, state = "APPROVED", reviewedBy = "auto") => ({ name, versions: [{ ...row(name, source()), state, reviewedBy }] });
    // Superseded by a version that a person approved, or by one that was revoked: nothing left to confirm.
    db.skillPackage.findMany.mockResolvedValue([newest("auto"), newest("read", "APPROVED", "u-admin"), newest("gone", "REVOKED")]);
    db.skillVersion.findMany.mockResolvedValue([row("other", source({ sourceRepo: "other/skills" })), row("none", null), { ...row("broken", null), bundle: "{" }]);
    db.skillReport.findMany.mockResolvedValue([]);
    const { res } = await call("get", "/admin/queue", {});
    const facts = (rows: any[]) => rows.map(({ id, license, declaredSource, sourceMatches }) => [id, license, declaredSource?.sourceRepo ?? null, sourceMatches]);
    expect(facts(res.body.pending)).toEqual([["other", "MIT", "other/skills", false], ["none", "MIT", null, false], ["broken", null, null, false]]);
    expect(facts(res.body.unconfirmed)).toEqual([["auto", "MIT", "acme/skills", true]]);
    expect(res.body.pending[0]).not.toHaveProperty("bundle");
    expect(res.body.moreUnconfirmed).toBe(false);
    expect(res.body.unconfirmed[0]).not.toHaveProperty("bundle");
    // More than a hundred: the answer says so.
    let n = 0;
    db.skillPackage.findMany.mockImplementation(async () => { n++; return Array.from({ length: 20 }, (_, i) => newest(`s-${n}-${i}`)); });
    const many = (await call("get", "/admin/queue", {})).res.body;
    expect([many.unconfirmed.length, many.moreUnconfirmed, n]).toEqual([100, true, 6]);
  });

  it("refuses instead of leaving skills out when there are too many, and tries again after a minute", async () => {
    const page = (n: number) => Array.from({ length: 20 }, (_, i) => stored(`s-${n}-${i}`));
    let n = 0;
    db.skillPackage.findMany.mockImplementation(async () => page(n++));
    expect((await call("get", "/catalog", {})).err?.statusCode).toBe(503);
    expect(n).toBe(MAX_CATALOG / 20 + 1);
    db.skillPackage.findMany.mockReset().mockResolvedValue([]);
    expect((await call("get", "/catalog", {})).err?.statusCode).toBe(503);
    expect(db.skillPackage.findMany).not.toHaveBeenCalled();
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
    try { expect((await call("get", "/catalog", {})).err).toBeUndefined(); } finally { vi.useRealTimers(); }
  });

  it("keeps its address free", async () => {
    expect((await call("post", "/publish", { body: { ...publishBody, name: "catalog" } })).err?.statusCode).toBe(422);
  });
});

describe("own versions", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("come in pages of a hundred and say where the next one starts", async () => {
    vi.stubEnv("SKILL_STORE", "true");
    db.skillPublisher.findUnique.mockResolvedValue(publisher());
    const row = (i: number) => ({ id: `v${i}`, version: `1.0.${i}`, state: "APPROVED", sha256: "a".repeat(64), findings: [], reviewedBy: "auto", createdAt: new Date(0), package: { name: "alpha" } });
    db.skillVersion.findMany.mockResolvedValue(Array.from({ length: 101 }, (_, i) => row(i)));
    const { res } = await call("get", "/publisher/versions", {});
    expect([res.body.versions.length, res.body.next]).toEqual([100, "v99"]);
    db.skillVersion.findMany.mockResolvedValue([row(100)]);
    expect((await call("get", "/publisher/versions", { query: { after: "v99" } })).res.body).toMatchObject({ next: null, versions: [{ version: "1.0.100" }] });
    expect(db.skillVersion.findMany.mock.calls[1]![0]).toMatchObject({ where: { package: { publisherId: "pub1" } }, cursor: { id: "v99" }, skip: 1 });
    expect((await call("get", "/publisher/versions", { query: { after: ["v1", "v2"] } })).err?.name).toBe("ZodError");
  });

  it("take no address of a skill: one called `publisher` or `admin` stays readable", async () => {
    vi.stubEnv("SKILL_STORE", "true");
    const first = (path: string) => {
      const routes = (skillsRegistryRouter as any).stack.flatMap((l: any) => l.handle?.stack ?? [l]).filter((l: any) => l.route?.methods.get && l.regexp.test(path));
      return routes[0]?.route.path;
    };
    for (const name of ["publisher", "admin"]) {
      expect(first(`/${name}`)).toBe("/:name");
      expect(first(`/${name}/versions/1.0.0`)).toBe("/:name/versions/:version");
    }
    expect(first("/publisher/versions")).toBe("/publisher/versions");
    expect(first("/admin/skills/alpha/versions/1.0.0")).toBe("/admin/skills/:name/versions/:version");
  });
});
