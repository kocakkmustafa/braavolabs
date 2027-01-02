/**
 * The two reading addresses of the skill registry over HTTP and a real database (ENT-02): a publisher reads the own
 * versions in every state, a reviewer the files of one version. Invented data, no registry key.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBundle, bundleBytes, bundleDigest } from "../../modules/skills-registry/bundle";
import { scanBundle } from "../../modules/skills-registry/scan";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

describe.skipIf(!hasTestDb)("reading skill versions", () => {
  const id = randomUUID().slice(0, 8), secret = randomUUID() + randomUUID();
  const mine = `read-${id}-mine`, theirs = `read-${id}-theirs`, SECRET_REASON = `written in the log ${id}`;
  let db: ReturnType<typeof makeClient>, server: ReturnType<ReturnType<typeof express>["listen"]>, base = "";
  const tenants: string[] = [], tokens: Record<string, string> = {};
  const digests: Record<string, string> = {};

  const version = async (packageId: string, name: string, v: string, data: { state: "NEEDS_REVIEW" | "APPROVED" | "REJECTED" | "REVOKED"; reviewedBy?: string; frontName?: string; tamper?: boolean }, at: number) => {
    const bundle = buildBundle(new Map([["SKILL.md", Buffer.from(`---\nname: ${data.frontName ?? name}\ndescription: Example.\nlicense: MIT\n---\n\nVersion ${v}, günlük.\n`)], ["notes/a.txt", Buffer.from("plain text")]]));
    const { sha256, size, files } = bundleDigest(bundle);
    digests[`${name}@${v}`] = sha256;
    await db.skillVersion.create({ data: {
      packageId, version: v, sourceRepo: "acme/skills", sourceRef: `v${v}`, bundle: bundleBytes(bundle) + (data.tamper ? " " : ""), sha256, size, skillMd: bundle.files[0]!.content,
      files: files as object[], findings: scanBundle(bundle, name) as object[], state: data.state, reviewedBy: data.reviewedBy ?? null, createdAt: new Date(Date.UTC(2026, 0, 1, 0, at)),
    } });
  };
  const get = async (who: string | null, path: string) => {
    const res = await fetch(`${base}${path}`, { headers: who ? { Authorization: `Bearer ${tokens[who]}` } : {} });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const files = (who: string | null, name: string, v: string) => get(who, `/skills/admin/skills/${name}/versions/${v}`);

  beforeAll(async () => {
    bindEnvToTestDb();
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", `reviewer-${id}@example.invalid`);
    vi.resetModules();
    db = makeClient();
    const users: Record<string, string> = {};
    for (const who of ["publisher", "other", "nobody", "reviewer"]) {
      const { tenantId } = await seedTenant(db, `read-${id}-${who}`);
      tenants.push(tenantId);
      users[who] = randomUUID();
      // The workspace role is the highest for everybody: it must not make anyone a reviewer.
      await db.user.create({ data: { id: users[who], tenantId, role: "OWNER", email: `${who}-${id}@example.invalid`, emailVerifiedAt: new Date() } });
      tokens[who] = jwt.sign({ tenantId, userId: users[who], role: "OWNER", plan: "FREE" }, secret, { algorithm: "HS256", expiresIn: "1h" });
    }
    for (const [who, name] of [["publisher", mine], ["other", theirs]] as const) {
      const p = await db.skillPublisher.create({ data: { userId: users[who]!, handle: name } });
      const { id: pkg } = await db.skillPackage.create({ data: { name, publisherId: p.id, description: "Example." } });
      await version(pkg, name, "1.0.0", { state: "APPROVED", reviewedBy: "auto" }, 1);
      if (who === "other") continue;
      await version(pkg, name, "1.1.0", { state: "REVOKED", reviewedBy: users.reviewer }, 2);
      await version(pkg, name, "1.2.0", { state: "REJECTED", frontName: "another-name" }, 3);
      await version(pkg, name, "1.3.0", { state: "REJECTED", reviewedBy: users.reviewer }, 4);
      await version(pkg, name, "1.4.0", { state: "NEEDS_REVIEW" }, 5);
      await version(pkg, name, "1.5.0", { state: "NEEDS_REVIEW", tamper: true }, 6);
    }
    await db.skillRevocation.createMany({ data: [{ name: mine, version: "1.1.0", sha256: digests[`${mine}@1.1.0`]!, reason: "synthetic reason" }, { name: theirs, version: "1.1.0", sha256: "0".repeat(64), reason: "of somebody else" }] });
    await db.activityLog.create({ data: { tenantId: tenants[3]!, actor: users.reviewer!, action: "skill.reject", resource: "skill", details: { name: mine, version: "1.3.0", reason: SECRET_REASON } } });
    const { skillsRegistryRouter } = await import("../../modules/skills-registry/skills.router");
    const { errorHandler } = await import("../../middleware/error");
    server = express().use("/skills", skillsRegistryRouter).use(errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  beforeEach(() => { vi.stubEnv("SKILL_STORE", "true"); });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await db.skillRevocation.deleteMany({ where: { name: { in: [mine, theirs] } } });
    await db.skillVersion.deleteMany({ where: { package: { name: { in: [mine, theirs] } } } });
    await db.skillPackage.deleteMany({ where: { name: { in: [mine, theirs] } } });
    await db.skillPublisher.deleteMany({ where: { handle: { in: [mine, theirs] } } });
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("gives a publisher the own versions in every state, newest first, with the reason where one is kept", async () => {
    const { status, body } = await get("publisher", "/skills/publisher/versions");
    expect(status).toBe(200);
    expect(body).toMatchObject({ publisher: { handle: mine, verified: false, status: "ACTIVE" }, next: null });
    expect(body.versions.map((v: any) => [v.name, v.version, v.state, v.reasonFrom, v.reason])).toEqual([
      [mine, "1.5.0", "NEEDS_REVIEW", null, null],
      [mine, "1.4.0", "NEEDS_REVIEW", null, null],
      [mine, "1.3.0", "REJECTED", "reviewer", "reason not kept"],
      [mine, "1.2.0", "REJECTED", "scan", `frontmatter name "another-name" is not the package name "${mine}"`],
      [mine, "1.1.0", "REVOKED", "revocation", "synthetic reason"],
      [mine, "1.0.0", "APPROVED", null, null],
    ]);
    expect(Object.keys(body.versions[0]).sort()).toEqual(["findings", "name", "publishedAt", "reason", "reasonFrom", "sha256", "state", "version"]);
    expect(body.versions[4]).toMatchObject({ sha256: digests[`${mine}@1.1.0`], publishedAt: "2026-01-01T00:02:00.000Z" });
    expect(body.versions[3].findings).toContainEqual(expect.objectContaining({ level: "block", code: "frontmatter.name" }));
    expect(JSON.stringify(body)).not.toContain(SECRET_REASON);
  });

  it("never mixes publishers, also when a page starts at a version of somebody else", async () => {
    expect((await get("other", "/skills/publisher/versions")).body.versions.map((v: any) => v.name)).toEqual([theirs]);
    const foreign = await db.skillVersion.findFirstOrThrow({ where: { package: { name: mine }, version: "1.5.0" } });
    const body = (await get("other", `/skills/publisher/versions?after=${foreign.id}`)).body;
    expect(body.versions.every((v: any) => v.name === theirs)).toBe(true);
    expect((await get("nobody", "/skills/publisher/versions")).body).toEqual({ publisher: null, versions: [], next: null });
    expect((await get("reviewer", "/skills/publisher/versions")).body.versions).toEqual([]);
    expect((await get(null, "/skills/publisher/versions")).status).toBe(401);
  });

  it("gives a reviewer the files, state, digest and findings of a version in every state", async () => {
    const states = { "1.0.0": "APPROVED", "1.1.0": "REVOKED", "1.2.0": "REJECTED", "1.3.0": "REJECTED", "1.4.0": "NEEDS_REVIEW" };
    for (const [v, state] of Object.entries(states)) {
      const { status, body } = await files("reviewer", mine, v);
      expect(status).toBe(200);
      expect(body).toMatchObject({ name: mine, version: v, state, sha256: digests[`${mine}@${v}`], publisher: { handle: mine, verified: false, status: "ACTIVE" }, sourceRepo: "acme/skills", sourceRef: `v${v}`, license: "MIT", declaredSource: null, sourceMatches: false });
      expect(body.files).toEqual([{ path: "SKILL.md", content: expect.stringContaining(`Version ${v}, günlük.`) }, { path: "notes/a.txt", content: "plain text" }]);
      expect(body.findings).toContainEqual(expect.objectContaining({ level: "info", code: "license", detail: "license: MIT" }));
    }
    expect((await files("reviewer", mine, "1.1.0")).body).toMatchObject({ reasonFrom: "revocation", reason: "synthetic reason" });
    expect((await files("reviewer", mine, "1.3.0")).body).toMatchObject({ reasonFrom: "reviewer", reason: "reason not kept" });
  });

  it("refuses everybody else, a version that does not exist and files that do not fit their digest", async () => {
    for (const who of ["publisher", "other", "nobody"]) {
      const { status, body } = await files(who, mine, "1.4.0");
      expect(status).toBe(403);
      expect(JSON.stringify(body)).not.toContain("günlük");
    }
    expect((await files(null, mine, "1.4.0")).status).toBe(401);
    expect((await files("reviewer", mine, "9.9.9")).status).toBe(404);
    expect((await files("reviewer", mine, "latest")).status).toBe(404);
    expect((await files("reviewer", `${mine}%00`, "1.4.0")).status).toBe(404);
    const changed = await files("reviewer", mine, "1.5.0");
    expect(changed.status).toBe(409);
    expect(changed.body).not.toHaveProperty("files");
  });

  it("changes nothing and counts no download", async () => {
    const all = () => Promise.all([
      db.skillPackage.findMany({ where: { name: mine } }), db.skillVersion.findMany({ where: { package: { name: mine } }, orderBy: { id: "asc" } }),
      db.skillPublisher.findMany({ where: { handle: mine } }), db.activityLog.count({ where: { tenantId: { in: tenants } } }),
    ]);
    const before = await all();
    for (const v of ["1.0.0", "1.4.0"]) expect((await files("reviewer", mine, v)).status).toBe(200);
    expect((await get("publisher", "/skills/publisher/versions")).status).toBe(200);
    expect(await all()).toEqual(before);
  });

  it("answers like an address that does not exist while the switch is off, and leaves the public addresses as they are", async () => {
    vi.stubEnv("SKILL_STORE", "");
    for (const who of ["publisher", "reviewer"]) {
      const unknown = await get(who, "/skills/publisher/nothing");
      expect(unknown.status).toBe(404);
      expect(await get(who, "/skills/publisher/versions")).toEqual(unknown);
      expect(await files(who, mine, "1.4.0")).toEqual(unknown);
    }
    for (const store of ["", "true"]) {
      vi.stubEnv("SKILL_STORE", store);
      expect((await get(null, `/skills/${mine}`)).body.versions.map((v: any) => v.version)).toEqual(["1.0.0"]);
      expect((await get(null, `/skills/${mine}/versions/1.4.0`)).status).toBe(404);
    }
  });
});
