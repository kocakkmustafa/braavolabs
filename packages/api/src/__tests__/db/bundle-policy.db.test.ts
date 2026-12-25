/**
 * EK3-02: the pre-install policy preview over its whole path, on real PostgreSQL with MCP_AUTHORITY_READ on. The real
 * issuer grants and revokes, the real export route answers, and the answer carries the authority revision a client pins.
 *
 * With EK302_CLIENTS=<folder holding `cli` and `desktop` checkouts, dependencies installed> the compiled CLI and the
 * desktop panel read the same route with their preview switches on. CI has no checkout of those repositories, so that
 * part is skipped there; what they accept is held by their own tests.
 */
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";
import { installIssuerRole, issuerTransaction } from "./mcp-issuer-role";

// The provider answers only the issuer's identity question. Nothing else leaves the process.
const send = vi.hoisted(() => vi.fn(async (_url: string, init: { body?: string }) => init.body
  ? Response.json({ jsonrpc: "2.0", id: JSON.parse(init.body).id, result: { content: [{ type: "text", text: JSON.stringify({ id: 42 }) }] } })
  : Response.json({ id: 42 })));
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));

bindEnvToTestDb();
const clients = process.env.EK302_CLIENTS;
const REV = /^[a-f0-9]{64}$/;
type Answer = { toolName: string; effective: string; previewOnly: boolean; revision: string | null };

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("bundle policy preview", () => {
  const key = randomUUID();
  // Letters only: a package may not carry an identifier that looks like a key or a number.
  const slug = "demo-" + randomUUID().replace(/[^a-f]/g, "").padEnd(6, "x");
  const http = globalThis.fetch;
  // This body also runs without a database, to collect the names of the tests.
  const db = hasTestDb ? makeClient() : (undefined as never);
  const tenants: string[] = [];
  let origin = "";
  let close = async () => {};
  let bearer = "";
  let foreign = "";
  let target: { companyId: string; agentId: string; installationId: string };
  let issue: (tool: string, grantRef: string) => Promise<{ id: string }>;
  let revoke: (bindingId: string, grantRef: string) => Promise<unknown>;
  const tool = (name: string) => `mcp_${slug}_${name}`;
  const manifest = {
    schemaVersion: "2", name: "Example", description: null, version: "1.0.0", syntheticDataRef: null,
    agents: [], pipelines: [], skillRequests: [], pluginRequests: [], connectorRequests: [{ provider: slug, scopes: ["read", "write"] }],
  };

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("MCP_AUTHORITY_READ", "true");
    const { exportRouter } = await import("../../modules/export/router");
    const { errorHandler } = await import("../../middleware/error");
    const { manageBinding } = await import("../../scripts/mcp-issuer");
    const { encrypt } = await import("../../lib/encryption");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const server = express().use("/api/v1/export", express.json(), exportRouter, errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    close = async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
      await prisma.$disconnect();
    };
    await installIssuerRole(db);
    const { tenantId, companyId } = await seedTenant(db, "bundle-policy");
    const other = await seedTenant(db, "bundle-other");
    tenants.push(tenantId, other.tenantId);
    foreign = other.companyId;
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
    const accountId = randomUUID();
    await db.user.create({ data: { id: accountId, tenantId, role: "ADMIN", email: accountId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: accountId, role: "OWNER" } });
    const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "test", tools: [tool("read"), tool("write")] } });
    const connector = await db.connector.create({ data: {
      slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/",
    } });
    const install = await db.tenantConnector.create({ data: {
      tenantId, connectorId: connector.id, audience: "https://api.githubcopilot.com", scopes: ["read", "write", "get_me"],
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic_only" }), tenantId + "|tenant_connector|" + connector.id),
      cachedToolsManifest: [{ name: "read", description: "Read data" }, { name: "write", description: "Write data" }],
    } });
    target = { companyId, agentId: agent.id, installationId: install.id };
    bearer = jwt.sign({ tenantId, userId: accountId, role: "OWNER" }, key);
    const issuer = (input: unknown) => manageBinding(issuerTransaction(db), input);
    issue = async (toolName, grantRef) => {
      const full = { tenantId, accountId, ...target, toolName };
      const { prior: _prior, ...seen } = await issuer({ action: "inspect", target: full }) as Record<string, unknown>;
      return await issuer({ ...seen, action: "issue", target: full, githubId: 42, baseline: "require-approval",
        restriction: "require-approval", operator: "operator.alpha", grantRef }) as { id: string };
    };
    revoke = (bindingId, grantRef) => issuer({ action: "revoke", tenantId, bindingId, operator: "operator.alpha", grantRef });
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await close();
    await db.connector.deleteMany({ where: { slug } });
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  const ask = async (toolName: string, companyId = target.companyId) => {
    const response = await http(`${origin}/api/v1/export/${companyId}/micro-app/policy`, {
      method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ manifest, agentId: target.agentId, installationId: target.installationId, toolName }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return await response.json() as Answer;
  };
  const denied = (toolName: string) => ({ toolName, effective: "deny", previewOnly: true, revision: null });

  it("names the authority revision, moves it with the grant and has none without a grant", async () => {
    expect(await ask(tool("read"))).toEqual(denied(tool("read")));
    const grant = await issue(tool("read"), "CHG-1");
    const first = await ask(tool("read"));
    expect(first).toEqual({ toolName: tool("read"), effective: "require-approval", previewOnly: true, revision: expect.stringMatching(REV) });
    expect(await ask(tool("read"))).toEqual(first);
    // The revision belongs to this one tool and company; the other tool and a foreign company stay closed.
    expect(await ask(tool("write"))).toEqual(denied(tool("write")));
    expect(await ask(tool("read"), foreign)).toEqual(denied(tool("read")));
    vi.stubEnv("MCP_AUTHORITY_READ", "false");
    expect(await ask(tool("read"))).toEqual(denied(tool("read")));
    vi.stubEnv("MCP_AUTHORITY_READ", "true");
    await revoke(grant.id, "REV-1");
    expect(await ask(tool("read"))).toEqual(denied(tool("read")));
    const again = await issue(tool("read"), "CHG-2");
    const second = await ask(tool("read"));
    expect(second.revision).toMatch(REV);
    expect(second.revision).not.toBe(first.revision);
    await revoke(again.id, "REV-2");
  }, 120_000);

  it.skipIf(!clients)("lets the CLI and the desktop app pin one and the same revision", async () => {
    const root = mkdtempSync(join(tmpdir(), "ek302-"));
    try {
      const grant = await issue(tool("read"), "CHG-3");
      const official = "https://braavolabs.com/api/v1";
      const text = JSON.stringify(manifest);

      // The compiled CLI in a home of its own; only the official host is led to this test server.
      const cli = join(clients!, "cli");
      const home = join(root, "home");
      mkdirSync(join(home, ".braavo"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, "manifest.json"), text);
      writeFileSync(join(home, ".braavo", "config.json"), JSON.stringify({ apiUrl: official, token: bearer }), { mode: 0o600 });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ek302", version: "0.0.0" }));
      symlinkSync(join(cli, "node_modules"), join(root, "node_modules"), "dir");
      const build = spawnSync(process.execPath, [join(cli, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(root, "dist")],
        { cwd: cli, encoding: "utf8" });
      expect(build.status, build.stdout + build.stderr).toBe(0);
      const preload = join(root, "route.cjs");
      writeFileSync(preload, `require("node:os").homedir = () => ${JSON.stringify(home)};
const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (!String(url).startsWith("${official}/export/")) throw new Error("Unexpected request");
  return real(String(url).replace("https://braavolabs.com", "${origin}"), init);
};`);
      const run = (...extra: string[]) => new Promise<{ code: number; policy: Record<string, unknown> }>((resolve, reject) => {
        execFile(process.execPath, ["--require", preload, join(root, "dist", "braavo.js"), "skills", "catalog", "--import-from", "micro-app", "--dir", ".",
          "--company", target.companyId, "--agent", target.agentId, "--installation", target.installationId, ...extra, "--json"], {
          cwd: home, env: { PATH: process.env.PATH, LANG: "C", BRAAVO_NO_KEYCHAIN: "1", BRAAVO_MCP_AUTHORITY_PREVIEW: "1" },
        }, (error, stdout, stderr) => {
          try { resolve({ code: Number(error?.code ?? 0), policy: JSON.parse(stdout).policy }); }
          catch { reject(new Error(stderr || String(error))); }
        });
      });
      const seen = await run();
      const direct = await ask(tool("read"));
      expect(seen).toMatchObject({ code: 0, policy: { status: "available", authorized: false, unchecked: 0, revision: expect.stringMatching(REV), tools: [
        { toolName: tool("read"), effective: "require-approval", revision: direct.revision },
        { toolName: tool("write"), effective: "deny", revision: null },
      ] } });
      const revision = String(seen.policy.revision);
      expect(await run("--revision", revision)).toEqual(seen);

      // The desktop panel, with a click as a person makes it.
      class Element {
        children: Element[] = []; files: unknown[] = []; style = {}; value = ""; textContent = ""; disabled = false;
        onchange = () => {}; onclick = async () => {};
        append(...all: Element[]) { this.children.push(...all); }
        setAttribute() {}
      }
      vi.stubGlobal("document", { createElement: () => new Element() });
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        if (!url.startsWith(official + "/export/")) throw new Error("Unexpected request");
        return http(url.replace("https://braavolabs.com", origin), init);
      });
      const { permissionPreview } = await import(/* @vite-ignore */ join(clients!, "desktop/src/permission-preview.ts"));
      const panel = permissionPreview(false, { cfg: { apiUrl: official, token: bearer }, current: () => true }) as Element;
      const [, picker, , output, company, agent, installation, button] = panel.children;
      picker.children[0].files = [new Blob([text])];
      picker.children[0].onchange();
      company.children[0].value = target.companyId;
      agent.children[0].value = target.agentId;
      installation.children[0].value = target.installationId;
      await vi.waitFor(() => expect(output.textContent).toContain(slug));
      await button.onclick();
      expect(output.textContent).toContain(`${slug} · read · Approval required`);
      expect(output.textContent).toContain(`${slug} · write · Blocked`);
      expect(output.textContent).toContain("Policy revision " + revision);

      // The issuer takes the grant back: both clients say that what the person saw no longer holds.
      await revoke(grant.id, "REV-3");
      const moved = await run("--revision", revision);
      expect(moved).toMatchObject({ code: 8, policy: { status: "changed", tools: [], expected: revision } });
      await button.onclick();
      expect(output.textContent).toContain(`Expected revision ${revision}, current revision ${moved.policy.revision}.`);
      await button.onclick();
      expect(output.textContent).toContain(`${slug} · read · Blocked`);
      expect(output.textContent).toContain("Policy revision " + moved.policy.revision);
    } finally {
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
