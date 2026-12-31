/**
 * EK3-06 over the whole path, with SIGNED_BUNDLES on: a company is exported as a signed package, somebody else checks
 * it and applies it, and the new agents hold what the package asked for and nothing else. Real routes, real database,
 * keys made here. With BRAAVO_CLI_DIST the real command line exports, verifies and applies as well.
 */
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeTarGz } from "../../modules/skills-registry/__tests__/tar-fixture";
import { publicKeyB64, signCanonical, verifyCanonical } from "../../modules/skills-registry/signing";
import { bindEnvToTestDb, dbTestsRequired, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const CLI_DIST = process.env.BRAAVO_CLI_DIST;
if (dbTestsRequired && !CLI_DIST) {
  throw new Error("BRAAVO_CLI_DIST is unset while CI=true/REQUIRE_DB_TESTS=1: the CLI-to-platform test must run in CI, not skip.");
}

describe.skipIf(!hasTestDb)("signed packages", { timeout: 180_000 }, () => {
  const secret = randomUUID() + randomUUID(), id = randomUUID().replace(/[^a-f]/g, "").padEnd(8, "x").slice(0, 8);
  const skill = `pack-${id}`, slug = `crm-${id}`, email = `${randomUUID()}@example.invalid`;
  const key = generateKeyPairSync("ed25519").privateKey;
  const root = mkdtempSync(join(tmpdir(), "signed-bundle-"));
  const tenants: string[] = [];
  let db: ReturnType<typeof makeClient>;
  let port = 0, close = async () => {}, source: { tenantId: string; companyId: string }, target: { tenantId: string; companyId: string };
  let author = "", installer = "", member = "", connectorId = "";
  const tool = (name: string) => `mcp_${slug}_${name}`;
  const api = async (token: string, path: string, body: unknown, method = "POST") => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  const requests = () => ({
    skillRequests: [{ name: skill, version: "1.0.0", permissions: ["files.read"] }], pluginRequests: [] as unknown[],
    connectorRequests: [{ provider: slug, scopes: ["read"] }],
  });
  const exported = async (body: unknown = requests()) => {
    const answer = await api(author, `/export/${source.companyId}/micro-app/signed`, body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body as { signedBundle: string; signature: string };
  };
  const apply = (bundle: object, bindings?: unknown, token = installer) => api(token, "/export/micro-app/apply", { ...bundle, confirm: true, ...(bindings ? { bindings } : {}) });
  const companies = () => db.company.count({ where: { tenantId: target.tenantId } });

  beforeAll(async () => {
    bindEnvToTestDb();
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("SIGNED_BUNDLES", "true");
    vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", email);
    vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", key.export({ type: "pkcs8", format: "pem" }).toString());
    vi.resetModules();
    db = makeClient();
    const { exportRouter } = await import("../../modules/export/router");
    const { skillsRegistryRouter, setSourceFetcher } = await import("../../modules/skills-registry/skills.router");
    const { errorHandler } = await import("../../middleware/error");
    setSourceFetcher(async () => makeTarGz([
      { path: "skills/.braavo-publisher", content: skill },
      { path: "skills/SKILL.md", content: `---\nname: ${skill}\ndescription: Weekly report.\nlicense: MIT\npermissions: files.read\n---\n\nSummarise the week.\n` },
    ]));
    const server = express().use(express.json({ limit: "1mb" })).use("/api/v1/export", exportRouter).use("/api/v1/skills", skillsRegistryRouter).use(errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
    close = () => new Promise<void>(done => server.close(() => done()));

    const person = async (tenantId: string, role: "ADMIN" | "MEMBER", mail = `${randomUUID()}@example.invalid`) => {
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, role, email: mail, emailVerifiedAt: new Date() } });
      return { userId, token: jwt.sign({ tenantId, userId, role, plan: "FREE" }, secret, { algorithm: "HS256", expiresIn: "1h" }) };
    };
    source = await seedTenant(db, "bundle-source"); target = await seedTenant(db, "bundle-target");
    tenants.push(source.tenantId, target.tenantId);
    const owner = await person(source.tenantId, "ADMIN", email);
    author = owner.token;
    installer = (await person(target.tenantId, "ADMIN")).token;
    member = (await person(target.tenantId, "MEMBER")).token;
    await db.companyMember.create({ data: { tenantId: source.tenantId, companyId: source.companyId, userId: owner.userId, role: "OWNER" } });
    await db.pipeline.deleteMany({ where: { companyId: source.companyId } });
    await db.agent.deleteMany({ where: { companyId: source.companyId } });
    await db.company.update({ where: { id: source.companyId, tenantId: source.tenantId }, data: { name: "Reports" } });
    await db.agent.create({ data: { companyId: source.companyId, name: "Writer", role: "writer", model: "local", systemPrompt: "private words", tools: [] } });
    await db.pipeline.create({ data: { companyId: source.companyId, name: "Weekly", trigger: "MANUAL", steps: [{ name: "draft", agentRole: "writer", order: 0 }] } });

    const connector = await db.connector.create({ data: {
      slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true, authMethod: "API_KEY", mcpServerUrl: "https://api.example.invalid/mcp/",
    } });
    connectorId = connector.id;
    await db.tenantConnector.create({ data: {
      tenantId: target.tenantId, connectorId, audience: "https://api.example.invalid", scopes: ["read", "write"], encryptedCredentials: "synthetic",
      cachedToolsManifest: [{ name: "read", description: "Read data" }, { name: "write", description: "Write data" }],
    } });

    expect((await api(author, "/skills/publisher", { handle: skill })).status).toBe(201);
    expect((await api(author, "/skills/publish", { name: skill, version: "1.0.0", repo: "acme/skills", ref: "v1.0.0" })).status).toBe(201);
    expect((await api(author, `/skills/${skill}/versions/1.0.0/approve`, {})).status).toBe(200);
  });

  afterAll(async () => {
    await close();
    vi.unstubAllEnvs();
    await db.tenantConnector.deleteMany({ where: { connectorId } });
    await db.connector.deleteMany({ where: { slug } });
    await db.skillRevocation.deleteMany({ where: { name: skill } });
    await db.skillVersion.deleteMany({ where: { package: { name: skill } } });
    await db.skillPackage.deleteMany({ where: { name: skill } });
    await db.skillPublisher.deleteMany({ where: { handle: skill } });
    await dropTenants(db, tenants);
    await db.$disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  it("applies a signed package as a draft whose agents hold only what it asked for", async () => {
    const bundle = await exported();
    expect(verifyCanonical(bundle.signedBundle, bundle.signature, publicKeyB64(key))).toBe(true);
    for (const secretText of ["private words", source.tenantId, source.companyId, email]) expect(bundle.signedBundle).not.toContain(secretText);

    const done = await apply(bundle, [{ agent: "agent-1", tools: [tool("read")] }]);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body).toMatchObject({ status: "DRAFT", skills: [{ name: skill, version: "1.0.0" }], unboundConnectors: [] });
    const company = await db.company.findFirstOrThrow({ where: { id: done.body.companyId, tenantId: target.tenantId }, include: { agents: true, pipelines: true } });
    expect(company.status).toBe("DRAFT");
    expect(company.agents.map(a => a.tools)).toEqual([[tool("read")]]);
    expect(company.pipelines).toMatchObject([{ enabled: false, steps: [{ name: "draft", agentRole: "writer", config: { needsApproval: true } }] }]);
    const log = await db.activityLog.findFirstOrThrow({ where: { tenantId: target.tenantId, action: "bundle.apply", resourceId: company.id } });
    expect(log.details).toMatchObject({ connectorTools: [tool("read")], skills: [`${skill}@1.0.0`], version: "1.0.0" });

    // Without a choice nothing is connected, and the answer says so.
    const plain = await apply(bundle);
    expect(plain.body).toMatchObject({ unboundConnectors: [{ provider: slug, scopes: ["read"] }] });
    expect((await db.agent.findMany({ where: { companyId: plain.body.companyId } })).map(a => a.tools)).toEqual([[]]);
  });

  it("creates nothing when the signature, a tool, a skill or the person is not right", async () => {
    const bundle = await exported(), before = await companies();
    const resign = (change: (m: any) => void, signer = key) => {
      const data = JSON.parse(bundle.signedBundle); change(data);
      const { text, signature } = signCanonical(data, signer);
      return { signedBundle: text, signature };
    };
    const refusals: Array<[string, Promise<{ status: number }>, number]> = [
      ["changed text", apply({ ...bundle, signedBundle: bundle.signedBundle.replace('"read"', '"write"') }), 400],
      ["another signer", apply(resign(() => {}, generateKeyPairSync("ed25519").privateKey)), 400],
      ["another kind", apply(resign(d => { d.kind = "skill-catalog"; })), 400],
      ["a tool the package did not ask for", apply(bundle, [{ agent: "agent-1", tools: [tool("read"), tool("write")] }]), 403],
      ["an unknown agent", apply(bundle, [{ agent: "agent-9", tools: [tool("read")] }]), 400],
      ["a connector tool on an agent", apply(resign(d => { d.manifest.agents[0].toolNames = [tool("read")]; })), 400],
      ["a plugin", apply(resign(d => { d.manifest.pluginRequests = [{ name: "helper", version: "1.0.0", permissions: ["files.read"] }]; })), 409],
      ["a skill that needs more", apply(await exported({ ...requests(), skillRequests: [{ name: skill, version: "1.0.0", permissions: ["web.read"] }] })), 403],
      ["a skill nobody released", apply(await exported({ ...requests(), skillRequests: [{ name: skill, version: "9.9.9", permissions: ["files.read"] }] })), 409],
      ["a member without the right", apply(bundle, undefined, member), 403],
      ["no confirmation", api(installer, "/export/micro-app/apply", bundle), 400],
      ["somebody else's company", api(installer, `/export/${source.companyId}/micro-app/signed`, requests()), 404],
    ];
    for (const [what, answer, status] of refusals) expect((await answer).status, what).toBe(status);
    expect(await companies()).toBe(before);
    // A tool that the package asked for, but that this organization does not have.
    const other = await exported({ ...requests(), connectorRequests: [{ provider: slug, scopes: ["read", "purge"] }] });
    expect((await apply(other, [{ agent: "agent-1", tools: [tool("purge")] }])).status).toBe(400);
    expect(await companies()).toBe(before);
  });

  it("keeps who does what and when, and signs nothing that would lose something", async () => {
    const team = await db.company.create({ data: { tenantId: source.tenantId, name: "Team", slug: `team-${id}` } });
    const owner = await db.companyMember.findFirstOrThrow({ where: { tenantId: source.tenantId, companyId: source.companyId } });
    await db.companyMember.create({ data: { tenantId: source.tenantId, companyId: team.id, userId: owner.userId, role: "OWNER" } });
    const agent = (name: string, role: string, tools: string[] = []) => db.agent.create({ data: { companyId: team.id, name, role, model: "local", systemPrompt: "x", tools } });
    await agent("Writer", "writer", ["recall_memory"]);
    await agent("Checker", "reviewer");
    const steps = [{ name: "publish", agentRole: "writer", order: 2 }, { name: "draft", agentRole: "writer", order: 0 }, { name: "facts", agentRole: "reviewer", order: 1 }, { name: "tone", agentRole: "reviewer", order: 1 }];
    const job = await db.pipeline.create({ data: { companyId: team.id, name: "Weekly", trigger: "MANUAL", steps } });
    const nothing = { skillRequests: [], pluginRequests: [], connectorRequests: [] };
    const sign = (body: object = nothing) => api(author, `/export/${team.id}/micro-app/signed`, body);

    const first = await sign();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const done = await apply(first.body);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const made = await db.company.findFirstOrThrow({ where: { id: done.body.companyId, tenantId: target.tenantId }, include: { agents: true, pipelines: true } });
    expect(made.pipelines[0].steps).toMatchObject(steps);
    expect(Object.fromEntries(made.agents.map(a => [a.role, a.tools]))).toEqual({ writer: ["recall_memory"], reviewer: [] });

    const refused = async (what: string, body?: object) => expect(await sign(body), what).toMatchObject({ status: 409, body: { code: "bundle_not_portable" } });
    await refused("a plugin", { ...nothing, pluginRequests: [{ name: "helper", version: "1.0.0", permissions: ["files.read"] }] });
    await refused("a scope the command line would refuse", { ...nothing, connectorRequests: [{ provider: slug, scopes: ["token.read"] }] });
    const set = (data: object) => db.pipeline.update({ where: { id: job.id, company: { tenantId: source.tenantId } }, data });
    const { importedPlaybookConfig } = await import("../../modules/templates/playbook");
    await set({ config: importedPlaybookConfig({ maxUsd: 1 }) });
    await refused("a playbook, whose limit does not travel");
    await set({ config: {} });
    await set({ steps: Array.from({ length: 101 }, (_, order) => ({ name: `s${order}`, agentRole: "writer", order })) });
    await refused("more steps than fit");
    await set({ steps: [{ name: "delegate:writer", agentRole: "writer", order: 0 }] });
    expect((await sign()).status).toBe(422);
    await set({ steps });
    const old = await agent("Old", "helper", ["no_such_tool"]);
    await refused("a tool that is gone");
    await db.agent.update({ where: { id: old.id, company: { tenantId: source.tenantId } }, data: { tools: ["generate_image"] } });
    await refused("a tool that nobody can assign");
    await db.agent.update({ where: { id: old.id, company: { tenantId: source.tenantId } }, data: { name: "Checker", role: "reviewer", tools: [] } });
    await refused("two agents that a step cannot tell apart");
  });

  it.skipIf(!CLI_DIST)("the real command line exports, verifies and applies, and refuses a changed file", async () => {
    const dist = join(root, "cli", "dist");
    cpSync(CLI_DIST!, dist, { recursive: true });
    cpSync(resolve(CLI_DIST!, "../package.json"), join(root, "cli", "package.json"));
    symlinkSync(resolve(CLI_DIST!, "../node_modules"), join(root, "cli", "node_modules"), "junction");
    const pins = join(dist, "daemon", "skill-registry-key.js"), text = readFileSync(pins, "utf8");
    const pin = /exports\.SKILL_REGISTRY_PUBLIC_KEY = "[^"]*";/;
    expect(text).toMatch(pin);
    writeFileSync(pins, text.replace(pin, `exports.SKILL_REGISTRY_PUBLIC_KEY = ${JSON.stringify(publicKeyB64(key))};`));
    const preload = join(root, "local.cjs");
    writeFileSync(preload, `require("node:os").homedir = () => process.env.HOME; const f = globalThis.fetch;
globalThis.fetch = async (url, init) => { const u = new URL(url); if (u.origin !== "https://braavolabs.com") throw new Error("blocked"); const r = await f(process.env.LOCAL_API + u.pathname + u.search, init); return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } }); };`);
    const run = (who: string, token: string, args: string[], on = "1") => new Promise<{ code: number; out: string }>(done => {
      const home = join(root, who);
      mkdirSync(join(home, ".braavo"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token }), { mode: 0o600 });
      execFile(process.execPath, ["--require", preload, join(dist, "braavo.js"), "skills", "bundle", ...args], { cwd: root, timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", BRAAVO_SIGNED_BUNDLES: on, LANG: "C", LOCAL_API: `http://127.0.0.1:${port}` } },
        (err, stdout, stderr) => done({ code: err ? Number(err.code ?? 1) : 0, out: stdout + stderr }));
    });
    writeFileSync(join(root, "requests.json"), JSON.stringify(requests()));
    writeFileSync(join(root, "bindings.json"), JSON.stringify([{ agent: "agent-1", tools: [tool("read")] }]));
    const made = await run("author", author, ["export", source.companyId, "--requests", "requests.json", "--out", "package.json"]);
    expect(made.code, made.out).toBe(0);
    const checked = await run("installer", installer, ["verify", "package.json"]);
    expect(checked.code, checked.out).toBe(0);
    expect(checked.out).toContain(`Connection ${slug}: read`);
    const before = await companies();
    expect((await run("installer", installer, ["apply", "package.json"])).code).not.toBe(0); // no confirmation
    writeFileSync(join(root, "changed.json"), readFileSync(join(root, "package.json"), "utf8").replace('\\"read\\"', '\\"write\\"'));
    for (const step of [["verify", "changed.json"], ["apply", "changed.json", "--yes"]]) {
      const refused = await run("installer", installer, step);
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("signature of this package is not valid");
    }
    expect((await run("installer", installer, ["verify", "package.json"], "")).out).toContain("switched off");
    expect(await companies()).toBe(before);
    const applied = await run("installer", installer, ["apply", "package.json", "--bindings", "bindings.json", "--yes"]);
    expect(applied.code, applied.out).toBe(0);
    expect(applied.out).toContain(`Still to install: ${skill}@1.0.0`);
    expect(await companies()).toBe(before + 1);
  });

  it("refuses the package once its skill is revoked, and everything while the switch is off", async () => {
    const bundle = await exported();
    expect((await api(author, `/skills/${skill}/versions/1.0.0/revoke`, { reason: "synthetic" })).status).toBe(200);
    expect((await apply(bundle)).status).toBe(409);
    vi.stubEnv("SIGNED_BUNDLES", "false");
    expect((await apply(bundle)).status).toBe(404);
    expect((await api(author, `/export/${source.companyId}/micro-app/signed`, requests())).status).toBe(404);
    expect((await api(author, `/export/${source.companyId}/micro-app`, requests())).status).toBe(200);
    vi.stubEnv("SIGNED_BUNDLES", "true");
  });
});
