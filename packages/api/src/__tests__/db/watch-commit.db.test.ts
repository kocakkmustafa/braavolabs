import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

// MOB-12 part 2, schema batch 6: commit_watch_decision itself, as the real pairing executor. The API verifies the
// Watch's signature before it calls this; here it is any well-formed text. Pairing facts are seeded with triggers off.
it.skipIf(!hasTestDb || !pairingUrl)("a Watch decision decides the approval once, and never what stays with the phone", async () => {
  const db = makeClient();
  const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } } });
  const tenants: string[] = [];
  try {
    const seed = await seedTenant(db, "watchcommit");
    const other = await seedTenant(db, "watchother");
    tenants.push(seed.tenantId, other.tenantId);
    const { tenantId } = seed;
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId: seed.companyId, userId } });
    const runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId, workspaceId: seed.companyId } });
    const hex = () => "04" + (randomUUID() + randomUUID()).replaceAll("-", "").repeat(2);
    const [phone, watch, unsigned] = [hex(), hex(), hex()];
    const [owner, handset, intent] = [randomUUID(), randomUUID(), hex().slice(2, 66)];
    const hash = hex().slice(2, 66);
    const seeded = (...rows: ReturnType<typeof db.$executeRaw>[]) =>
      db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"), ...rows]);
    await seeded(
      db.$executeRaw`INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
        (${owner}, ${tenantId}, ${userId}, 'owner', now() - interval '1 minute', now() + interval '1 hour'),
        (${handset}, ${tenantId}, ${userId}, 'phone', now() - interval '1 minute', now() + interval '1 hour')`,
      db.$executeRaw`INSERT INTO pairing_intents (id, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id, public_key,
        created_at, decision, claimed_at) VALUES (${intent}, ${tenantId}, ${userId}, ${owner}, ${handset}, ${hash}, 'phone:a', 'key:a', ${phone},
        now() - interval '1 minute', 'APPROVE', now() - interval '1 minute')`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id) VALUES (${phone}, ${tenantId}, ${userId}, ${owner}, ${handset},
        ${hash}, 'phone:a', 'key:a', now() - interval '1 minute', now(), now() - interval '1 minute', ${intent})`,
      db.$executeRaw`INSERT INTO watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until, phone_signature)
        VALUES (${watch}, ${tenantId}, ${userId}, ${phone}, ${handset}, ${"watch:" + "a".repeat(32)}, ${"wkey:" + "a".repeat(32)}, now() + interval '1 day', ${"s".repeat(86)}),
        (${unsigned}, ${tenantId}, ${userId}, ${phone}, ${handset}, ${"watch:" + "b".repeat(32)}, ${"wkey:" + "b".repeat(32)}, now() + interval '1 day', NULL)`,
    );
    const ask = async (toolName: string | null, input: object = {}, by = watch) => {
      const [approvalId, grantId, actionHash] = ["p16_" + randomUUID(), "wg1_" + randomUUID(), "v1:" + hash];
      const review = JSON.stringify({ ...(toolName ? { toolName } : {}), tenantId, runId, input });
      await seeded(
        db.$executeRaw`INSERT INTO approvals (id, run_id, description, tenant_id, action_hash, nonce, expires_at, created_at) VALUES (${approvalId}, ${runId}, 'x',
          ${tenantId}, ${actionHash}, ${randomUUID()}, (now() + interval '10 minutes') AT TIME ZONE 'UTC', (now() - interval '1 minute') AT TIME ZONE 'UTC')`,
        db.$executeRaw`INSERT INTO paired_approvals (approval_id, tenant_id, company_id, pipeline_id, run_id, recipient_user_id, owner_session_id,
          phone_session_id, public_key, surface, relay_session_id, local_action_id, local_task_id, action_hash, expires_at, claimed_at, review_json)
          SELECT id, tenant_id, ${seed.companyId}, ${seed.pipelineId}, run_id, ${userId}, ${owner}, ${handset}, ${phone}, 'cli', 'relay', ${randomUUID()}, 'task',
          action_hash, expires_at AT TIME ZONE 'UTC', now(), ${review} FROM approvals WHERE id = ${approvalId}`,
        db.$executeRaw`INSERT INTO watch_decision_grants (grant_id, tenant_id, approval_id, watch_public_key, action_hash, nonce, expires_at)
          VALUES (${grantId}, ${tenantId}, ${approvalId}, ${by}, ${actionHash}, ${randomUUID().replaceAll("-", "")}, now() + interval '100 seconds')`,
      );
      return { approvalId, grantId, by };
    };
    type Ask = Awaited<ReturnType<typeof ask>>;
    const decide = (a: Ask, verdict: string, tenant = tenantId) => pairing.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenant}, true)`;
      const [row] = await tx.$queryRaw<{ receipt: string | null }[]>`
        SELECT commit_watch_decision(${a.grantId}, ${tenant}, ${a.by}, ${verdict}, ${"s".repeat(86)}) AS receipt`;
      return row!.receipt;
    });
    const stands = async (a: Ask) => {
      const row = await db.approval.findUniqueOrThrow({ where: { id: a.approvalId } });
      return `${row.status}:${row.decidedChannel ?? "-"}:${await db.watchDecision.count({ where: { approvalId: a.approvalId } })}`;
    };
    const effect = "run.executor.effect.v1";

    const plain = await ask(effect);
    expect(await decide(plain, "APPROVED", other.tenantId)).toBeNull();
    expect(await decide(plain, "MAYBE")).toBeNull();
    expect(await stands(plain)).toBe("PENDING:-:0");
    // Two at once: one decides, none is lost to a deadlock.
    const both = await Promise.all([decide(plain, "APPROVED"), decide(plain, "APPROVED")]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await stands(plain)).toBe("APPROVED:watch:1");
    expect(await decide(plain, "REJECTED")).toBeNull();
    const [audit] = await db.$queryRaw<{ channel: string; protocol: string; linked: bigint }[]>`
      SELECT d.channel, r.projection->>'protocol' AS protocol, (SELECT count(*) FROM paired_audit.links l WHERE l.receipt_id = d.receipt_id) AS linked
      FROM paired_audit.decisions d JOIN paired_audit.receipts r ON r.receipt_id = d.receipt_id WHERE d.approval_id = ${plain.approvalId}`;
    expect(audit).toEqual({ channel: "watch", protocol: "braavo.watch-decision-audit", linked: 1n });

    // A key the phone never signed for decides nothing.
    const foreign = await ask(effect, {}, unsigned);
    expect(await decide(foreign, "REJECTED")).toBeNull();
    expect(await stands(foreign)).toBe("PENDING:-:0");
    // What is read as a picture or a text: only a no.
    for (const a of [await ask("computer.click.v1"), await ask(effect, { review: { kind: "text" } })]) {
      expect(await decide(a, "APPROVED")).toBeNull();
      expect(await stands(a)).toBe("PENDING:-:0");
      expect(await decide(a, "REJECTED")).toMatch(/^wr1_/);
      expect(await stands(a)).toBe("REJECTED:watch:1");
    }
    // What only the phone's signature applies: neither.
    for (const tool of ["external_control.n8n.v1", "site.permission.v1", null]) {
      const a = await ask(tool);
      expect(await decide(a, "APPROVED")).toBeNull();
      expect(await decide(a, "REJECTED")).toBeNull();
      expect(await stands(a)).toBe("PENDING:-:0");
    }

    // The person who decided can be deleted, and so can the workspace. The decision stays decided until then.
    const forge = db.$executeRaw`UPDATE approvals SET decided_by = NULL WHERE id = ${plain.approvalId}`;
    await expect(forge).rejects.toThrow("Paired decision unavailable");
    const [runtime] = await db.$queryRaw<{ there: boolean }[]>`SELECT to_regrole('aicos_app') IS NOT NULL AS there`;
    const gone = (sql: string) => db.$transaction(async tx => {
      if (runtime!.there) await tx.$executeRawUnsafe("SET LOCAL ROLE aicos_app");
      await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      expect(await tx.$executeRawUnsafe(sql, sql.includes("users") ? userId : tenantId)).toBe(1);
      if (sql.includes("users")) {
        expect(await tx.$queryRaw`SELECT status::text, decided_by FROM approvals WHERE id = ${plain.approvalId}`)
          .toEqual([{ status: "APPROVED", decided_by: null }]);
        throw new Error("undo");
      }
    });
    await expect(gone("DELETE FROM users WHERE id = $1")).rejects.toThrow("undo");
    await gone("DELETE FROM tenants WHERE id = $1");
  } finally {
    await dropTenants(db, tenants);
    await db.$disconnect();
    await pairing.$disconnect();
  }
});
