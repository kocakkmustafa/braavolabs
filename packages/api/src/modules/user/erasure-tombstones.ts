/**
 * Erasure tombstones — re-apply account deletions after a database restore.
 *
 * Retention profile (short): product data is erased immediately on account
 * deletion, backups rotate every 30 days, and a restore must not bring erased
 * accounts back. Each erasure therefore leaves a tombstone holding only the
 * SHA-256 of the erased row id (no email, name or content):
 *
 *   - in the `erasure_tombstones` table, and
 *   - optionally, appended to a JSONL ledger at ERASURE_LEDGER_PATH. The
 *     ledger must live outside the database backup (separate volume/bucket):
 *     a restore rolls the table back to the backup point, so tombstones written
 *     after that backup survive only in the ledger.
 *
 * After a restore, `reapplyErasures` (scripts/reapply-erasures.ts) merges the
 * ledger into the table, deletes every tenant/user whose id hash has a
 * tombstone (cascades and detached-data.ts remove their dependent rows), and purges tombstones
 * past their expiry. Tombstones expire after the backup rotation plus margin;
 * by then no backup can still contain the erased rows.
 */
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { runWithoutTenant } from "../../lib/tenant-context";
import { recordSubscriptionEnd } from "../billing/subscription-end";
import { eraseDetachedTenantData, eraseDetachedUserData } from "./detached-data";

export const TOMBSTONE_RETENTION_DAYS = 37; // 30-day backup rotation + 7-day margin
const DAY_MS = 24 * 60 * 60 * 1000;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export type ErasureSubjectKind = "user" | "tenant";
export interface ErasureSubject { kind: ErasureSubjectKind; id: string }
export interface Tombstone { kind: ErasureSubjectKind; hash: string; erasedAt: Date; expiresAt: Date }

/** Same value as PostgreSQL `encode(sha256(convert_to(id, 'UTF8')), 'hex')`. */
export function subjectHash(id: string): string {
  return createHash("sha256").update(id, "utf8").digest("hex");
}

export function tombstonesFor(subjects: ErasureSubject[], now: Date): Tombstone[] {
  const expiresAt = new Date(now.getTime() + TOMBSTONE_RETENTION_DAYS * DAY_MS);
  return subjects.map(({ kind, id }) => {
    if (!id) throw new Error("Erasure subject id is required");
    return { kind, hash: subjectHash(id), erasedAt: now, expiresAt };
  });
}

async function insertTombstones(tx: { $executeRaw: (s: TemplateStringsArray, ...v: any[]) => Promise<unknown> }, tombstones: Tombstone[]) {
  for (const t of tombstones) {
    await tx.$executeRaw`INSERT INTO erasure_tombstones (subject_kind, subject_hash, erased_at, expires_at)
      VALUES (${t.kind}, ${t.hash}, ${t.erasedAt}::timestamptz AT TIME ZONE 'UTC', ${t.expiresAt}::timestamptz AT TIME ZONE 'UTC')
      ON CONFLICT (subject_kind, subject_hash)
      DO UPDATE SET expires_at = GREATEST(erasure_tombstones.expires_at, EXCLUDED.expires_at)`;
  }
}

/** Append tombstones to the external ledger (no-op without a path). */
export async function appendErasureLedger(tombstones: Tombstone[], ledgerPath?: string): Promise<void> {
  if (!ledgerPath || tombstones.length === 0) return;
  const lines = tombstones.map((t) => JSON.stringify({ kind: t.kind, hash: t.hash,
    erasedAt: t.erasedAt.toISOString(), expiresAt: t.expiresAt.toISOString() }) + "\n").join("");
  await appendFile(ledgerPath, lines, { mode: 0o600 });
}

/**
 * Persist tombstones (idempotent). Call BEFORE deleting the rows.
 *
 * - Without `tx` (previous behaviour): own transaction, then the ledger file
 *   is appended when `ledgerPath` is set.
 * - With `tx`: the row is written on the caller's transaction (one connection,
 *   commits or rolls back with the deletion) and NO ledger file is written;
 *   the caller appends it with `appendErasureLedger` after commit.
 */
export async function recordErasureTombstones(
  subjects: ErasureSubject[],
  options: { now?: Date; ledgerPath?: string; tx?: any } = {},
): Promise<Tombstone[]> {
  const tombstones = tombstonesFor(subjects, options.now ?? new Date());
  if (options.tx) {
    await insertTombstones(options.tx, tombstones);
    return tombstones;
  }
  await tenantTx(async (tx) => { await insertTombstones(tx, tombstones); });
  await appendErasureLedger(tombstones, options.ledgerPath);
  return tombstones;
}

/** Parse ledger JSONL strictly; any malformed line rejects the whole ledger. */
export function parseLedger(text: string): Tombstone[] {
  const out: Tombstone[] = [];
  text.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let row: unknown;
    try { row = JSON.parse(line); } catch { throw new Error(`Erasure ledger line ${index + 1} is not JSON`); }
    const r = row as Record<string, unknown>;
    const erasedAt = new Date(String(r.erasedAt)), expiresAt = new Date(String(r.expiresAt));
    if ((r.kind !== "user" && r.kind !== "tenant") || typeof r.hash !== "string" || !HASH_PATTERN.test(r.hash) ||
        Number.isNaN(erasedAt.getTime()) || Number.isNaN(expiresAt.getTime()) || expiresAt < erasedAt) {
      throw new Error(`Erasure ledger line ${index + 1} is invalid`);
    }
    out.push({ kind: r.kind, hash: r.hash, erasedAt, expiresAt });
  });
  return out;
}

export interface ReapplyResult { ledgerMerged: number; tenantsDeleted: number; usersDeleted: number; tombstonesPurged: number }

/** The only client surface the re-application needs: an interactive transaction. */
export interface ReapplyClient {
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, options?: { timeout?: number; maxWait?: number }): Promise<T>;
}

/**
 * Restore-time re-application. Runs as an explicit all-tenant maintenance
 * path in one transaction: merge ledger tombstones, delete matching tenants
 * (cascade) and users, then purge expired tombstones. Idempotent.
 *
 * Deleting a tenant row is allowed only for the tenant bound to the session
 * (row-level security on `tenants`), and an unbound maintenance session may
 * not delete at all. Under the restricted runtime role that DELETE therefore
 * matches 0 rows without an error, and an erased account would silently come
 * back. The restore script passes `client` connected as the schema owner
 * (MIGRATE_DATABASE_URL), whom that policy does not bind. Whatever the connection, the matches
 * are counted first and a short delete is an error, never a silent 0.
 */
export async function reapplyErasures(
  options: { ledger?: Tombstone[]; now?: Date; client?: ReapplyClient } = {},
): Promise<ReapplyResult> {
  const now = options.now ?? new Date();
  const ledger = options.ledger ?? [];
  const run = async (tx: Prisma.TransactionClient): Promise<ReapplyResult> => {
    for (const t of ledger) {
      await tx.$executeRaw`INSERT INTO erasure_tombstones (subject_kind, subject_hash, erased_at, expires_at)
        VALUES (${t.kind}, ${t.hash}, ${t.erasedAt}::timestamptz AT TIME ZONE 'UTC', ${t.expiresAt}::timestamptz AT TIME ZONE 'UTC')
        ON CONFLICT (subject_kind, subject_hash)
        DO UPDATE SET expires_at = GREATEST(erasure_tombstones.expires_at, EXCLUDED.expires_at)`;
    }
    // Before the tenants go: the last member of an erased tenant disappears with it.
    const people = await tx.$queryRaw<Array<{ id: string }>>`SELECT u.id FROM users u
      JOIN erasure_tombstones e ON e.subject_kind = 'user' AND e.subject_hash = encode(sha256(convert_to(u.id, 'UTF8')), 'hex')`;
    for (const { id } of people) await eraseDetachedUserData(tx, id);
    const tenantsDue = await tx.$queryRaw<Array<{ id: string; stripe_customer_id: string | null; stripe_subscription_id: string | null }>>`SELECT t.id, t.stripe_customer_id, t.stripe_subscription_id FROM tenants t
      JOIN erasure_tombstones e ON e.subject_kind = 'tenant' AND e.subject_hash = encode(sha256(convert_to(t.id, 'UTF8')), 'hex')`;
    for (const t of tenantsDue) {
      await eraseDetachedTenantData(tx, t.id);
      // The backup may be older than the end of the subscription. Asked again by the running server; an ended one counts as done.
      await recordSubscriptionEnd(tx, t.id, { customerId: t.stripe_customer_id, subscriptionId: t.stripe_subscription_id });
    }
    const tenantsDeleted = await tx.$executeRaw`DELETE FROM tenants t USING erasure_tombstones e
      WHERE e.subject_kind = 'tenant' AND e.subject_hash = encode(sha256(convert_to(t.id, 'UTF8')), 'hex')`;
    assertNothingSkipped("tenants", tenantsDue.length, tenantsDeleted);
    // Counted after the tenant delete: users removed by the cascade are already gone.
    const usersDue = await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM users u
      JOIN erasure_tombstones e ON e.subject_kind = 'user' AND e.subject_hash = encode(sha256(convert_to(u.id, 'UTF8')), 'hex')`;
    const usersDeleted = await tx.$executeRaw`DELETE FROM users u USING erasure_tombstones e
      WHERE e.subject_kind = 'user' AND e.subject_hash = encode(sha256(convert_to(u.id, 'UTF8')), 'hex')`;
    assertNothingSkipped("users", usersDue[0]?.n ?? 0, usersDeleted);
    const tombstonesPurged = await tx.$executeRaw`DELETE FROM erasure_tombstones WHERE expires_at < ${now}::timestamptz AT TIME ZONE 'UTC'`;
    return { ledgerMerged: ledger.length, tenantsDeleted, usersDeleted, tombstonesPurged };
  };
  return runWithoutTenant("maintenance:erasure-reapply", () =>
    options.client ? options.client.$transaction(async (tx) => {
      // An owner that is an ordinary role is held to the tenant policies too (BRA-112): declared here as tenantTx does it.
      await tx.$executeRaw`SELECT set_config('app.system_scope', 'on', true)`;
      return run(tx);
    }, { timeout: 120_000 }) : tenantTx(run, { timeout: 120_000 }));
}

function assertNothingSkipped(kind: string, due: number, deleted: number): void {
  if (deleted < due) {
    throw new Error(
      `Erasure re-application deleted ${deleted} of ${due} matching ${kind}; the connection role is not allowed to delete them ` +
      "(run it with the schema-owner connection, MIGRATE_DATABASE_URL). Nothing was changed.");
  }
}
