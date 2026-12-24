/**
 * GUV-02: what ends the stored permissions of a person (docs/sign-in-security.md).
 * Connector bindings and standing permissions are pinned to users.authority_version. Every change of the row raises it
 * except the bare number of the sessions. Run as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!hasTestDb || !redisUrl)("what ends the stored permissions of a person", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  const connectors: string[] = [];
  const load = async () => ({
    policy: await import("../../modules/approval/scoped-policy"),
    tools: await import("../../modules/marketplace/tool-authority"),
    exact: await import("../../modules/approval/exact-action"),
    context: await import("../../lib/tenant-context"),
    dbLib: await import("../../lib/db"),
  });
  let m: Awaited<ReturnType<typeof load>>;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", randomUUID());
    m = await load();
  }, 60_000);
  beforeEach(() => { vi.stubEnv("SIGN_OUT_EVERYWHERE", "true"); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    (await import("../../lib/redis")).redis.disconnect();
    await dropTenants(db, tenants);
    await db.connector.deleteMany({ where: { id: { in: connectors } } });
    await db.$disconnect();
  });

  /** A person with a claimed standing permission, an answer that is not claimed yet, and a connector tool. */
  async function person(role: "MEMBER" | "ADMIN" = "ADMIN") {
    const seed = await seedTenant(db, "authority-version");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    const userId = randomUUID();
    const inTenant = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
      m.context.runWithTenant(tenantId, () => m.dbLib.tenantTx(fn));
    // Somebody else runs the workspace, so that closing this account needs no handover.
    await db.user.create({ data: { id: randomUUID(), tenantId, role: "OWNER", email: `${randomUUID()}@example.invalid` } });
    await db.user.create({ data: { id: userId, tenantId, role, email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "MEMBER" } });
    const slug = `t${randomUUID()}`;
    const toolName = `mcp_${slug}_read`;
    const agent = await db.agent.create({ data: { companyId, name: "Reader", role: "research", systemPrompt: "Read", tools: [toolName] } });
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo",
      visibility: "PUBLIC", isApproved: true, authMethod: "API_KEY", mcpServerUrl: "https://example.org/mcp/" } });
    connectors.push(connector.id);
    const install = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, encryptedCredentials: randomUUID(),
      audience: "https://example.org", scopes: ["read"], cachedToolsManifest: [{ name: "read", description: "Read data" }] } });
    const runId = await seedRun(db, seed, "RUNNING");
    const target = { tenantId, userId, companyId, agentId: agent.id, runId, planVersion: 1 };
    const binding = () => db.$transaction((tx) => m.tools.observeMcpTarget(tx, {
      tenantId, accountId: userId, companyId, agentId: agent.id, installationId: install.id, toolName }), { isolationLevel: "RepeatableRead" });
    const scope = { ...target, role,
      authorizationRevision: await inTenant((tx) => m.policy.observePermissionRole(tx, target)),
      policyRevision: await inTenant((tx) => m.policy.currentPolicyRevision(tx)),
      toolName: "browser.read", origin: "https://example.org", mode: "auto", baseline: "inherit",
      restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
    async function answer() {
      const choice = { duration: "always", surface: "desktop", actionHash: `v1:${"1".repeat(64)}`, expiresAt: Date.now() + 600_000 };
      const { id } = await db.approval.create({ data: { ...m.exact.buildApprovalStamp(m.policy.permissionAction(scope, choice)),
        runId, type: "INPUT", status: "APPROVED", description: "Synthetic", decidedBy: userId, decidedAt: new Date(),
        decidedChannel: "desktop", decidedClientId: "client-1" } });
      return { id, claim: () => inTenant((tx) => m.policy.claimPermission(tx, scope, choice, id)) };
    }
    const standing = await answer();
    expect(await standing.claim()).toBe(true);
    const holds = () => inTenant((tx) => m.policy.checkPermission(tx, scope, standing.id));
    expect(await holds()).toBe(true);
    const waiting = await answer();
    const pinned = await binding();
    /** Does the connector binding made at the start still match? */
    const bound = async () => await binding().catch(() => null) === pinned;
    expect(await bound()).toBe(true);
    const row = () => db.user.findUniqueOrThrow({ where: { id: userId } });
    return { tenantId, userId, holds, bound, claimWaiting: waiting.claim, row };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  const session = async (p: Person) =>
    ({ userId: p.userId, tenantId: p.tenantId, role: "ADMIN" as const, tokenVersion: (await p.row()).tokenVersion ?? 0 });

  it("an ordinary sign-out ends nothing that is stored", async () => {
    const p = await person();
    const { endSessionsOf } = await import("../../lib/session-version");
    await endSessionsOf(await session(p));
    expect((await p.row()).tokenVersion).toBe(1);
    expect(await p.holds()).toBe(true);
    expect(await p.bound()).toBe(true);
    expect(await p.claimWaiting()).toBe(true);
  });

  it("signing out on all devices ends standing permissions and answers not claimed yet, and keeps the binding", async () => {
    const p = await person();
    const { signOutEverywhere } = await import("../../modules/auth/sign-out-everywhere");
    await m.context.runWithTenant(p.tenantId, async () => signOutEverywhere(await session(p)));
    expect(await p.holds()).toBe(false);
    expect(await p.claimWaiting()).toBe(false);
    expect(await p.bound()).toBe(true);
  });

  it("closing the account ends all of it", async () => {
    vi.stubEnv("ACCOUNT_CLOSURE", "true");
    // A plain member: no write of the role hides that the closure itself counts.
    const p = await person("MEMBER");
    const { closeAccount } = await import("../../modules/user/account-closure");
    await m.context.runWithTenant(p.tenantId, () =>
      closeAccount({ userId: p.userId, tenantId: p.tenantId }, { reference: "SUP-1", adminId: randomUUID() }));
    vi.stubEnv("ACCOUNT_CLOSURE", "false");
    expect(await p.holds()).toBe(false);
    expect(await p.claimWaiting()).toBe(false);
    expect(await p.bound()).toBe(false);
  });

  // One case for each column. A column without a case fails the test after this list.
  const earlier = () => new Date(Date.now() - 1000);
  const columns: Record<string, () => Prisma.UserUncheckedUpdateInput> = {
    email: () => ({ email: `${randomUUID()}@example.invalid` }),
    name: () => ({ name: "Another name" }),
    avatar_url: () => ({ avatarUrl: "https://example.org/a.png" }),
    role: () => ({ role: "OWNER" }),
    password_hash: () => ({ passwordHash: randomUUID() }),
    google_id: () => ({ googleId: randomUUID() }),
    github_id: () => ({ githubId: randomUUID() }),
    apple_id: () => ({ appleId: randomUUID() }),
    oidc_subject: () => ({ oidcSubject: randomUUID() }),
    email_verified_at: () => ({ emailVerifiedAt: null }),
    ai_consent_at: () => ({ aiConsentAt: earlier() }),
    email_verify_token_hash: () => ({ emailVerifyTokenHash: randomUUID() }),
    email_verify_token_expires_at: () => ({ emailVerifyTokenExpiresAt: earlier() }),
    reset_token_hash: () => ({ resetTokenHash: randomUUID() }),
    reset_token_expires_at: () => ({ resetTokenExpiresAt: earlier() }),
    created_at: () => ({ createdAt: earlier() }),
  };

  it("every column of the row has its case", async () => {
    const rows = await db.$queryRaw<Array<{ name: string }>>`
      SELECT column_name::text AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users'`;
    // token_version is the one exception, updated_at moves with every write, authority_version is the counter;
    // id and tenant_id have tests of their own.
    const special = ["id", "tenant_id", "token_version", "updated_at", "authority_version"];
    expect(rows.map((r) => r.name).sort()).toEqual([...Object.keys(columns), ...special].sort());
  });

  it.each(Object.keys(columns).flatMap((c) => [[c, "alone"], [c, "together with a sign-out"]]))(
    "a change of %s, %s, ends the permission and the binding", async (column, how) => {
      const p = await person();
      const before = (await p.row()).authorityVersion!;
      await db.user.update({ where: { id: p.userId }, data: {
        ...columns[column](), ...(how === "alone" ? {} : { tokenVersion: { increment: 1 } }) } });
      expect((await p.row()).authorityVersion).toBe(before + 1);
      expect(await p.holds()).toBe(false);
      expect(await p.bound()).toBe(false);
    });

  it("a role changed there and back ends them, and so does a write that changes nothing", async () => {
    const p = await person();
    for (const role of ["OWNER", "ADMIN"] as const) await db.user.update({ where: { id: p.userId }, data: { role } });
    expect(await p.holds()).toBe(false);
    expect(await p.bound()).toBe(false);
    for (const again of [
      (id: string) => db.$executeRaw`UPDATE users SET name = name WHERE id = ${id}`,
      (id: string) => db.$executeRaw`UPDATE users SET updated_at = now() WHERE id = ${id}`,
    ]) {
      const q = await person();
      await again(q.userId);
      expect(await q.holds()).toBe(false);
      expect(await q.bound()).toBe(false);
    }
  });

  it("another workspace, or another id, ends them", async () => {
    const other = await seedTenant(db, "authority-version-other");
    tenants.push(other.tenantId);
    for (const change of [{ tenantId: other.tenantId }, { id: randomUUID() }]) {
      const p = await person();
      const before = (await p.row()).authorityVersion!;
      if (change.tenantId) await db.companyMember.deleteMany({ where: { userId: p.userId } });
      const after = await db.user.update({ where: { id: p.userId }, data: change });
      expect(after.authorityVersion).toBe(before + 1);
      expect(await p.holds()).toBe(false);
      expect(await p.bound()).toBe(false);
    }
  });

  it("the version never goes down, and the number of the sessions is never empty", async () => {
    const p = await person();
    await db.user.update({ where: { id: p.userId }, data: { tokenVersion: 5, authorityVersion: 40 } });
    await db.user.update({ where: { id: p.userId }, data: { authorityVersion: 1 } });
    expect(await p.row()).toMatchObject({ authorityVersion: 41, tokenVersion: 5 });
    await db.user.update({ where: { id: p.userId }, data: { authorityVersion: null, tokenVersion: null } });
    expect(await p.row()).toMatchObject({ authorityVersion: 42, tokenVersion: 5 });
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: p.tenantId, email: `${id}@example.invalid`, tokenVersion: null, authorityVersion: null } });
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ authorityVersion: 0, tokenVersion: 0 });
  });

  it("the isolated issuer may read the version", () => {
    const sql = readFileSync(resolve(__dirname, "../../../../db/scripts/mcp-issuer-grants.sql"), "utf8");
    expect(sql).toMatch(/GRANT SELECT \([^)]*\bauthority_version\b[^)]*\) ON users TO aicos_mcp_issuer/);
  });
});
