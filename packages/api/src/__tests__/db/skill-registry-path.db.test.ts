/**
 * The skill registry from publishing to a revoked version, over HTTP and a real database, with keys
 * made here (EK3-01, ENT-02, ENT-03): publish, approve, install with a single-use approval, change
 * the registry key, install again, revoke, refuse.
 *
 * With BRAAVO_CLI_DIST (a built `dist` folder of the command line) the real command line takes the
 * same path; its two built-in keys are set in a throw-away copy. Without it the checks a client
 * makes are repeated here.
 */
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { makeTarGz } from "../../modules/skills-registry/__tests__/tar-fixture";
import { publicKeyB64, signRotation, verifyCanonical } from "../../modules/skills-registry/signing";
import { bindEnvToTestDb, dbTestsRequired, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const CLI_DIST = process.env.BRAAVO_CLI_DIST;
if (dbTestsRequired && !CLI_DIST) {
  throw new Error("BRAAVO_CLI_DIST is unset while CI=true/REQUIRE_DB_TESTS=1: the CLI-to-platform test must run in CI, not skip.");
}

/** Runs the real command line in an empty home against `api`. */
function commandLine(root: string, api: string, token: string, active: string, standby: string) {
  const dist = join(root, "cli", "dist"), home = join(root, "home");
  cpSync(CLI_DIST!, dist, { recursive: true });
  cpSync(resolve(CLI_DIST!, "../package.json"), join(root, "cli", "package.json"));
  symlinkSync(resolve(CLI_DIST!, "../node_modules"), join(root, "cli", "node_modules"), "junction");
  const pin = (file: string, name: string, value: string) => {
    const path = join(dist, "daemon", file), text = readFileSync(path, "utf8");
    const line = new RegExp(`exports\\.${name} = "[^"]*";`);
    expect(text).toMatch(line);
    writeFileSync(path, text.replace(line, `exports.${name} = ${JSON.stringify(value)};`));
  };
  pin("skill-registry-key.js", "SKILL_REGISTRY_PUBLIC_KEY", active);
  pin("skill-registry-pins.js", "SKILL_REGISTRY_STANDBY_KEY", standby);
  mkdirSync(join(home, ".braavo"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token }), { mode: 0o600 });
  const preload = join(root, "local.cjs");
  writeFileSync(preload, `require("node:os").homedir = () => process.env.HOME; const f = globalThis.fetch;
globalThis.fetch = async (url, init) => { const u = new URL(url); if (u.origin !== "https://braavolabs.com") throw new Error("blocked"); const r = await f(process.env.LOCAL_API + u.pathname + u.search, init); return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } }); };`);
  return {
    skill: (name: string) => join(home, ".braavo", "skills", name),
    run: (...args: string[]) => new Promise<{ code: number; out: string }>(done => {
      execFile(process.execPath, ["--require", preload, join(dist, "braavo.js"), "skills", ...args], { cwd: home, timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", BRAAVO_SKILL_STORE: "1", LANG: "C", LOCAL_API: api } },
        (err, stdout, stderr) => done({ code: err ? Number(err.code ?? 1) : 0, out: stdout + stderr }));
    }),
  };
}

it.skipIf(!hasTestDb)("a skill goes from publishing to revocation, across a change of the registry key", { timeout: 300_000 }, async () => {
  bindEnvToTestDb();
  const old = generateKeyPairSync("ed25519").privateKey, next = generateKeyPairSync("ed25519").privateKey;
  const secret = randomUUID() + randomUUID(), id = randomUUID().slice(0, 8), name = `path-${id}`;
  const email = `${id}@example.invalid`;
  vi.stubEnv("JWT_SECRET", secret);
  vi.stubEnv("SKILL_INSTALL_AUTHORITY", "true");
  vi.stubEnv("SKILL_STORE", "true");
  vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", email);
  vi.resetModules();
  const db = makeClient();
  const root = mkdtempSync(join(tmpdir(), "registry-path-"));
  const tenants: string[] = [];
  let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
  /** What a restart of the API with other settings is: the modules are read again. */
  const start = async (key: typeof old, rotation?: unknown) => {
    server?.close();
    vi.resetModules();
    vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", key.export({ type: "pkcs8", format: "pem" }).toString());
    vi.stubEnv("SKILL_REGISTRY_ROTATION", rotation ? Buffer.from(JSON.stringify(rotation)).toString("base64") : "");
    const { skillsRegistryRouter, setSourceFetcher } = await import("../../modules/skills-registry/skills.router");
    const { skillInstallRouter } = await import("../../modules/skill-install/router");
    const { errorHandler } = await import("../../middleware/error");
    setSourceFetcher(async (_repo, ref) => makeTarGz([
      { path: "skills/.braavo-publisher", content: name },
      { path: "skills/SKILL.md", content: `---\nname: ${name}\ndescription: Weekly report.\nlicense: MIT\npermissions: files.read\n---\n\nSummarise the week (${ref}).\n` },
      { path: "skills/catalog.json", content: JSON.stringify({ access: "free", sourceRef: "c0".repeat(20), sourceRepo: "acme/skills" }) },
    ]));
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/v1/skills", skillsRegistryRouter);
    app.use("/api/v1/skill-install/v1", skillInstallRouter());
    app.use(errorHandler);
    server = app.listen(port, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  };
  let port = 0;
  try {
    await start(old);
    const seed = await seedTenant(db, `path-${id}`);
    tenants.push(seed.tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, role: "ADMIN", email, emailVerifiedAt: new Date() } });
    const token = jwt.sign({ tenantId: seed.tenantId, userId, role: "ADMIN", plan: "FREE" }, secret, { algorithm: "HS256", expiresIn: "1h" });
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json().catch(() => null) as any };
    };
    const release = async (version: string) => {
      expect((await api("POST", "/skills/publish", { name, version, repo: "acme/skills", ref: `v${version}` })).status).toBe(201);
      expect((await api("POST", `/skills/${name}/versions/${version}/approve`, {})).body).toEqual({ state: "APPROVED" });
    };
    /** What the command line checks and asks before it writes a file. */
    const install = async (version: string, key: string) => {
      const pkg = (await api("GET", `/skills/${name}/versions/${version}`)).body;
      if (!pkg?.signedManifest || !verifyCanonical(pkg.signedManifest, pkg.signature, key)) return "signature";
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");
      const issued = await api("POST", "/skill-install/v1/decisions", { operation: "install", target: name, version, sha256: pkg.sha256, manifestHash: sha(pkg.signedManifest), permissions: ["files.read"] });
      if (issued.status !== 201) return "refused";
      const { current, approval, revocations } = issued.body;
      if (!verifyCanonical(revocations.signedList, revocations.signature, key)) return "list";
      const spend = () => api("POST", "/skill-install/v1/consume", { id: approval.id, decision: current, signedList: revocations.signedList });
      const first = await spend();
      expect((await spend()).status).toBe(409);
      return first.status === 200 ? "installed" : "refused";
    };

    expect((await api("POST", "/skills/publisher", { handle: name })).status).toBe(201);
    await release("1.0.0");
    const oldKey = publicKeyB64(old), nextKey = publicKeyB64(next);
    expect((await api("GET", "/skills/key-rotation")).status).toBe(404);
    expect(await install("1.0.0", oldKey)).toBe("installed");
    const cli = CLI_DIST ? commandLine(root, `http://127.0.0.1:${port}`, token, oldKey, nextKey) : null;
    if (cli) {
      const done = await cli.run("install", name, "--yes");
      expect(done.out).toContain("Installed");
      expect(readFileSync(join(cli.skill(name), "SKILL.md"), "utf8")).toContain("(v1.0.0)");
      expect(existsSync(join(dirname(cli.skill(name)), ".key-rotation.json"))).toBe(false);
    }

    // The registry changes to its standby key. The package approved before stays installable.
    const change = signRotation(oldKey, next);
    await start(next, change);
    expect((await api("GET", "/skills/key-rotation")).body).toEqual(change);
    expect(await install("1.0.0", oldKey)).toBe("signature");
    expect(await install("1.0.0", nextKey)).toBe("installed");
    await release("1.1.0");
    expect(await install("1.1.0", nextKey)).toBe("installed");
    if (cli) {
      const done = await cli.run("update", name, "--yes");
      expect(done.out).toContain("Updated");
      expect(readFileSync(join(cli.skill(name), "SKILL.md"), "utf8")).toContain("(v1.1.0)");
      expect(JSON.parse(readFileSync(join(dirname(cli.skill(name)), ".key-rotation.json"), "utf8"))).toEqual(change);
    }

    // The curated catalog: only what a verified publisher released enters, and a revoked version leaves it.
    const catalog = async () => {
      const { signedCatalog, signature } = (await api("GET", "/skills/catalog")).body;
      expect(verifyCanonical(signedCatalog, signature, nextKey)).toBe(true);
      return (JSON.parse(signedCatalog).skills as Array<{ name: string; version: string }>).filter(s => s.name === name).map(s => s.version);
    };
    expect(await catalog()).toEqual([]);
    expect((await api("POST", "/skills/publish", { name, version: "1.2.0", repo: "acme/skills", ref: "v1.2.0" })).body.state).toBe("NEEDS_REVIEW");
    expect((await api("POST", `/skills/publisher/${name}/verify`, {})).status).toBe(200);
    expect((await api("POST", `/skills/${name}/versions/1.2.0/approve`, {})).status).toBe(200);
    expect(await catalog()).toEqual(["1.2.0"]);
    if (cli) {
      const all = await cli.run("store", "--verify");
      expect(all.out).toContain(`${name}@1.2.0`);
      expect(all.out).toContain(`acme/skills@${"c0".repeat(20)}`);
      expect(all.code).toBe(0);
      expect(JSON.parse((await cli.run("store", name, "--json")).out)).toMatchObject({ ok: true, samples: [{ name, version: "1.2.0", trust: "VERIFIED", sourceRepo: "acme/skills" }] });
    }
    // A clean update of a verified publisher is released at once, but a person has to confirm it for the catalog.
    expect((await api("POST", "/skills/publish", { name, version: "1.3.0", repo: "acme/skills", ref: "v1.3.0" })).body.state).toBe("APPROVED");
    const released = (await api("GET", `/skills/${name}/versions/1.3.0`)).body;
    expect(await catalog()).toEqual([]);
    expect((await api("GET", "/skills/admin/queue")).body.unconfirmed).toContainEqual(expect.objectContaining({ version: "1.3.0", license: "MIT", sourceMatches: true }));
    expect((await api("POST", `/skills/${name}/versions/1.3.0/approve`, {})).body).toEqual({ state: "APPROVED" });
    expect(await catalog()).toEqual(["1.3.0"]);
    expect((await api("GET", `/skills/${name}/versions/1.3.0`)).body).toEqual(released); // same signature for those who have it
    expect((await api("POST", `/skills/${name}/versions/1.3.0/approve`, {})).status).toBe(409);
    expect((await api("POST", `/skills/${name}/versions/1.3.0/revoke`, { reason: "synthetic" })).status).toBe(200);
    expect(await catalog()).toEqual([]);
    expect((await api("GET", "/skills/admin/catalog")).body.excluded).toContainEqual({ name, version: "1.3.0", reason: "revoked" });
    if (cli) expect((await cli.run("store", name)).code).toBe(6); // not in the catalog

    // The new version is revoked: refused at install, switched off where it is installed.
    expect((await api("POST", `/skills/${name}/versions/1.1.0/revoke`, { reason: "synthetic" })).body).toEqual({ state: "REVOKED" });
    expect(await install("1.1.0", nextKey)).toBe("signature");
    const list = (await api("GET", "/skills/revocations")).body;
    expect(verifyCanonical(list.signedList, list.signature, nextKey)).toBe(true);
    expect(list.entries).toContainEqual(expect.objectContaining({ name, version: "1.1.0" }));
    if (cli) {
      expect((await cli.run("check")).out).toContain(name);
      expect(JSON.parse(readFileSync(join(cli.skill(name), ".braavo-skill.json"), "utf8")).revoked).toMatchObject({ reason: "synthetic" });
      expect((await cli.run("install", `${name}@1.1.0`, "--yes")).code).not.toBe(0);
    }

    // The old key is worthless now, also for somebody who holds it: a server that signs with it is refused.
    await start(old);
    if (cli) {
      const refused = await cli.run("install", `${name}@1.0.0`, "--yes");
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("signature does not verify");
    }
  } finally {
    server?.close();
    vi.unstubAllEnvs();
    await db.skillRevocation.deleteMany({ where: { name } });
    await db.skillVersion.deleteMany({ where: { package: { name } } });
    await db.skillPackage.deleteMany({ where: { name } });
    await db.skillPublisher.deleteMany({ where: { handle: name } });
    await dropTenants(db, tenants);
    await db.$disconnect();
    rmSync(root, { recursive: true, force: true });
  }
});
