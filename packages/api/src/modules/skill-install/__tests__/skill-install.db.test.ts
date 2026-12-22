import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { signedVersion, skillMd, syntheticRegistry } from "./fixture";

bindEnvToTestDb();

// ENT-03: POST /skill-install/v1/decisions and /consume over real HTTP, real
// auth and real Postgres reads (users under tenantTx, skill registry tables,
// signed revocation list). With TEST_RUNTIME_DATABASE_URL the router runs as
// restricted aicos_app. The router is the one index.ts mounts, with the
// database approval store. Synthetic registry key generated here.
it.skipIf(!hasTestDb)(
  "ENT-03: organization authority, signed permission source and revocation over real Postgres",
  async () => {
    const secret = randomUUID();
    const reg = syntheticRegistry();
    vi.stubEnv("JWT_SECRET", secret);
    vi.stubEnv("SKILL_INSTALL_AUTHORITY", "true");
    vi.stubEnv("SKILL_REGISTRY_PRIVATE_KEY", reg.key.export({ type: "pkcs8", format: "pem" }).toString());
    const { skillInstallRouter } = await import("../router");
    const { _resetRevocationCache } = await import("../../skills-registry/skills.router");
    const { errorHandler } = await import("../../../middleware/error");
    const { sha256 } = await import("../contract");
    const db = makeClient();
    const app = express();
    app.use("/api/v1/skill-install/v1", express.json(), skillInstallRouter(), errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const tenants: string[] = [];
    const name = `ent03-${randomUUID().slice(0, 8)}`;
    let publisherId = "";
    try {
      await once(server, "listening");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/skill-install/v1`;
      const seed = await seedTenant(db, "ent03");
      const other = await seedTenant(db, "ent03-other");
      tenants.push(seed.tenantId, other.tenantId);
      const admin = randomUUID();
      const member = randomUUID();
      const outsider = randomUUID();
      await db.user.create({ data: { id: admin, tenantId: seed.tenantId, role: "ADMIN", email: `${admin}@example.invalid` } });
      await db.user.create({ data: { id: member, tenantId: seed.tenantId, role: "MEMBER", email: `${member}@example.invalid` } });
      await db.user.create({ data: { id: outsider, tenantId: other.tenantId, role: "OWNER", email: `${outsider}@example.invalid` } });
      const md = skillMd("web.read, files.write", "", name);
      const v = signedVersion(reg.key, md, name);
      const publisher = await db.skillPublisher.create({ data: { userId: admin, handle: name, verified: true } });
      publisherId = publisher.id;
      const pkg = await db.skillPackage.create({ data: { name, publisherId, description: "synthetic", trust: "VERIFIED" } });
      const row = await db.skillVersion.create({
        data: {
          packageId: pkg.id,
          version: v.version,
          sourceRepo: "acme/skills",
          sourceRef: "v1.2.0",
          bundle: v.bundle,
          sha256: v.sha256,
          size: Buffer.byteLength(v.bundle),
          skillMd: md,
          files: [],
          findings: [],
          state: "APPROVED",
          signedManifest: v.signedManifest,
          signature: v.signature,
          reviewedBy: "auto",
          reviewedAt: v.reviewedAt,
        },
      });
      _resetRevocationCache();

      const request = {
        operation: "install",
        target: name,
        version: v.version,
        sha256: v.sha256,
        manifestHash: sha256(v.signedManifest!),
        permissions: ["web.read", "files.write"],
      };
      const call = (path: string, body: unknown, uid: string, tenantId: string) =>
        fetch(base + path, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${jwt.sign({ userId: uid, tenantId, role: "MEMBER" }, secret)}`,
          },
        });
      const consumeBody = (o: { approval: { id: string; decision: unknown }; revocations: { signedList: string } }) => ({
        id: o.approval.id,
        decision: o.approval.decision,
        signedList: o.revocations.signedList,
      });

      // A tenant MEMBER is not organization authority; a token naming another tenant is refused.
      expect((await call("/decisions", request, member, seed.tenantId)).status).toBe(409);
      expect([401, 409]).toContain((await call("/decisions", request, outsider, seed.tenantId)).status);
      expect((await call("/decisions", { ...request, permissions: ["web.read"] }, admin, seed.tenantId)).status).toBe(409);

      const issued = await call("/decisions", request, admin, seed.tenantId);
      expect(issued.status).toBe(201);
      const out = await issued.json();
      expect(out.current.principal).toBe(`${seed.tenantId}/${admin}`);
      expect(out.current.scope.permissions).toEqual(["web.read", "files.write"]);
      expect(out.revocations.entries).toEqual([]);

      // A demotion between issue and consume refuses and leaves the approval unspent.
      await db.user.update({ where: { id: admin }, data: { role: "MEMBER" } });
      expect((await call("/consume", consumeBody(out), admin, seed.tenantId)).status).toBe(409);
      await db.user.update({ where: { id: admin }, data: { role: "ADMIN" } });
      // Promoting back moved the user row: the old decision is no longer current.
      expect((await call("/consume", consumeBody(out), admin, seed.tenantId)).status).toBe(409);
      const approval = (o: { approval: { id: string } }) => db.skillInstallApproval.findUniqueOrThrow({ where: { id: o.approval.id } });
      const stored = await approval(out);
      expect(stored).toMatchObject({ tenantId: seed.tenantId, userId: admin, operation: "install", skillName: name, consumedAt: null });
      expect(stored.expiresAt.getTime()).toBe(out.approval.expiresAt);
      expect(stored.expiresAt.getTime() - stored.issuedAt.getTime()).toBe(5 * 60_000);

      const fresh = await (await call("/decisions", request, admin, seed.tenantId)).json();
      expect((await call("/consume", consumeBody(fresh), member, seed.tenantId)).status).toBe(409);
      // Eight parallel spends of one approval: exactly one wins, and a replay is refused.
      const raced = await Promise.all(Array.from({ length: 8 }, () => call("/consume", consumeBody(fresh), admin, seed.tenantId)));
      expect(raced.map((r) => r.status).sort()).toEqual([200, ...Array(7).fill(409)]);
      expect((await call("/consume", consumeBody(fresh), admin, seed.tenantId)).status).toBe(409);
      expect((await approval(fresh)).consumedAt).not.toBeNull();

      // A revocation, written as the moderator route writes it, refuses both consume and issue.
      const third = await (await call("/decisions", request, admin, seed.tenantId)).json();
      await db.skillVersion.update({ where: { id: row.id }, data: { state: "REVOKED" } });
      await db.skillRevocation.create({ data: { name, version: v.version, sha256: v.sha256, reason: "synthetic" } });
      _resetRevocationCache();
      expect((await call("/consume", consumeBody(third), admin, seed.tenantId)).status).toBe(409);
      expect((await approval(third)).consumedAt).toBeNull();
      expect((await call("/decisions", request, admin, seed.tenantId)).status).toBe(409);
    } finally {
      server.close();
      await db.skillRevocation.deleteMany({ where: { name } }).catch(() => undefined);
      await db.skillPackage.deleteMany({ where: { name } }).catch(() => undefined);
      if (publisherId) await db.skillPublisher.delete({ where: { id: publisherId } }).catch(() => undefined);
      await dropTenants(db, tenants);
      await db.$disconnect();
      vi.unstubAllEnvs();
    }
  },
  60_000,
);
