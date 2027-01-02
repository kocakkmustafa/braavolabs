import { randomInt } from "node:crypto";
import { env } from "../config/env";
import { tenantTx } from "./db";
import { runWithoutTenant } from "./tenant-context";
import { PrismaClient } from "@prisma/client";
import { configureCredentialExecutor, type AuthorityTransaction } from "./device-credential-store";
import { currentTenantId } from "./tenant-context";
import { configurePairingSessions } from "../modules/auth/pairing-sessions";

// No fallback to the app pool. Do not log errors containing a DSN.
export async function bootstrapPairing() {
  const url = process.env.PAIRING_DATABASE_URL;
  if (!url && process.env.PAIRING_PASSWORD_SESSIONS !== "true") {
    // A disabled process must still support logout while another replica
    // can issue handles. Provision the executor on every API before login.
    const [role] = await runWithoutTenant("startup:pairing", () => tenantTx(tx =>
      tx.$queryRaw<{ configured: boolean }[]>`SELECT EXISTS (SELECT FROM pg_roles r
        WHERE rolname = 'aicos_pairing' AND has_table_privilege(r.oid, to_regclass('public.pairing_sessions'), 'INSERT')) AS configured`));
    if (role?.configured) throw new Error("Pairing retirement executor required");
    return null;
  }
  if (!url) throw new Error("Pairing executor required");
  const db = new PrismaClient({ datasources: { db: { url } }, log: [] });
  const disconnect = () => db.$disconnect();
  try {
    const [identity] = await db.$queryRaw<{ ok: boolean }[]>`
      SELECT current_user = 'aicos_pairing' AND current_user = session_user
        AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit)
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
        AND NOT has_schema_privilege('public','CREATE')
        AND NOT has_database_privilege(current_database(),'CREATE')
        AND current_schema = 'public'
        AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
          AND c.relkind IN ('r','p') AND (c.relowner = r.oid
            OR has_table_privilege(c.oid,'DELETE,TRUNCATE,TRIGGER,REFERENCES')
            OR (has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE') AND c.relname NOT IN
              ('users','activity_log','pairing_sessions','pairing_receipts','pairing_intents',
               'device_credentials','pairing_challenges','paired_approvals','paired_outbox',
               'approvals','runs','pipelines','companies','company_members',
               'watch_credentials','watch_decision_grants','watch_decisions',
               'telegram_links','telegram_updates',
               'artifact_drafts','artifact_reviews','review_subjects','phone_installations'))
            OR (c.relname IN ('telegram_links','telegram_updates') AND has_any_column_privilege(c.oid,'INSERT'))
            OR (c.relname IN ('runs','pipelines','companies','company_members','paired_outbox')
              AND has_any_column_privilege(c.oid,'INSERT,UPDATE'))
            -- EK1-06: the lasting key of a phone is only added here; its guard ends the one before.
            OR (c.relname IN ('approvals','phone_installations') AND has_any_column_privilege(c.oid,'UPDATE'))
            OR (c.relname = 'paired_approvals' AND has_any_column_privilege(c.oid,'INSERT'))
            OR (c.relname = 'watch_decisions' AND has_any_column_privilege(c.oid,'INSERT,UPDATE'))))
        -- MOB-12: Watch keys and grants change only by a one-way revocation;
        -- consumption and decisions are written by consume_watch_grant alone.
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid IN (to_regclass('public.watch_credentials'),
            to_regclass('public.watch_decision_grants')) AND attnum > 0
          AND NOT attisdropped AND attname <> 'revoked_at'
          AND has_column_privilege(attrelid,attnum,'UPDATE'))
        -- AJS-10: the Telegram gate consumes an update and locks its link, nothing else.
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped
          AND ((attrelid = to_regclass('public.telegram_links') AND attname <> 'revoked_at')
            OR (attrelid = to_regclass('public.telegram_updates') AND attname NOT IN ('consumed_at','outcome')))
          AND has_column_privilege(attrelid,attnum,'UPDATE'))
        -- KOD-07: a draft is only aborted (the words of a rejection with it, and erased later), a review starts open and is only previewed or closed, a subject never changes.
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = to_regclass('public.artifact_reviews')
          AND attname IN ('reviewed_at','closed_at','decision','receipt_ref') AND has_column_privilege(attrelid,attnum,'INSERT'))
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped
          AND ((attrelid = to_regclass('public.artifact_drafts') AND attname NOT IN ('aborted_at','cleared_text','words','words_digest'))
            OR (attrelid = to_regclass('public.artifact_reviews') AND attname NOT IN ('reviewed_at','closed_at','decision','receipt_ref'))
            OR attrelid = to_regclass('public.review_subjects'))
          AND has_column_privilege(attrelid,attnum,'UPDATE'))
        AND (NOT ${process.env.ARTIFACT_REVIEW === "true"} OR (
          has_function_privilege(to_regprocedure('public.lock_artifact_review(text,text,text,text,text,text,text)'), 'EXECUTE')
          AND has_function_privilege(to_regprocedure('public.artifact_decision_audited(text,text,text)'), 'EXECUTE')
          AND has_table_privilege('artifact_drafts','SELECT') AND has_table_privilege('artifact_drafts','INSERT')
          AND has_column_privilege('artifact_drafts','aborted_at','UPDATE') AND has_column_privilege('artifact_drafts','cleared_text','UPDATE')
          AND has_table_privilege('artifact_reviews','SELECT') AND has_column_privilege('artifact_reviews','nonce','INSERT')
          AND has_column_privilege('artifact_reviews','decision','UPDATE')
          AND has_table_privilege('review_subjects','SELECT') AND has_table_privilege('review_subjects','INSERT')))
        AND (NOT ${process.env.ARTIFACT_REVIEW === "true" && process.env.ARTIFACT_REVIEW_WORDS === "true"} OR 2 = (
          SELECT count(*) FROM pg_attribute WHERE attrelid = to_regclass('public.artifact_drafts')
            AND attname IN ('words','words_digest') AND NOT attisdropped AND has_column_privilege(attrelid,attnum,'UPDATE')))
        AND (NOT ${process.env.WATCH_DECISIONS === "true"} OR (
          has_function_privilege(to_regprocedure('public.consume_watch_grant(text,text,text,text,text)'), 'EXECUTE')
          AND has_table_privilege('watch_credentials','SELECT') AND has_table_privilege('watch_credentials','INSERT')
          AND has_table_privilege('watch_decision_grants','SELECT') AND has_table_privilege('watch_decision_grants','INSERT')
          AND has_column_privilege('watch_credentials','revoked_at','UPDATE')
          AND has_column_privilege('watch_decision_grants','revoked_at','UPDATE')
          AND has_table_privilege('watch_decisions','SELECT')))
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'approvals'::regclass AND attnum > 0
          AND NOT attisdropped AND attname NOT IN ('id','tenant_id','run_id','action_hash','expires_at','nonce','description','amount_usd','created_at')
          AND has_column_privilege(attrelid,attnum,'INSERT'))
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'paired_approvals'::regclass AND attnum > 0
          AND NOT attisdropped AND attname NOT IN ('claimed_at','revoked_at')
          AND has_column_privilege(attrelid,attnum,'UPDATE'))
        AND (NOT ${process.env.PAIRED_APPROVAL_OUTBOX === "true"} OR (
          has_table_privilege('paired_outbox','SELECT')
          AND has_column_privilege('paired_approvals','claimed_at','UPDATE')
          AND has_function_privilege('public.lock_paired_grant(text,text,text)','EXECUTE')
          AND has_function_privilege(to_regprocedure('public.end_paired_delivery(text,text,text)'),'EXECUTE')))
        AND (NOT ${process.env.PAIRED_PHONE_DECISIONS === "true"} OR (has_function_privilege(
          to_regprocedure('public.commit_signed_paired_decision(text,text,text,text,text,text,text,text,text,text,text,bigint,text)'),
          'EXECUTE')
          AND has_function_privilege(to_regprocedure('public.read_paired_receipt(text,text,text)'), 'EXECUTE')
          AND has_function_privilege(to_regprocedure('public.read_paired_link(text,text,text)'), 'EXECUTE')
          AND EXISTS (SELECT FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace ns ON ns.oid = c.relnamespace
            WHERE ns.nspname = 'paired_audit' AND c.relname = 'receipts'
              AND t.tgname = 'link_receipt' AND t.tgenabled IN ('O','A'))
          AND NOT has_schema_privilege('paired_audit','USAGE')))
        AND (NOT ${process.env.PAIRED_PHONE_STOP === "true"} OR (has_function_privilege(
          to_regprocedure('public.commit_signed_paired_stop(text,text,text,text,text,text,text,text,text,text,bigint)'), 'EXECUTE')
          AND has_function_privilege(to_regprocedure('public.read_paired_stop_link(text,uuid,text)'), 'EXECUTE')
          AND NOT has_schema_privilege('paired_audit','USAGE')))
        AND NOT has_any_column_privilege('users','INSERT')
        AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'users'::regclass AND attnum > 0
          AND NOT attisdropped AND attname <> 'updated_at' AND has_column_privilege(attrelid,attnum,'UPDATE'))
        AND has_column_privilege('users','password_hash','SELECT')
        AND has_column_privilege('users','updated_at','UPDATE')
        AND has_table_privilege('pairing_sessions','INSERT')
        AND has_table_privilege('pairing_intents','INSERT')
        AND has_table_privilege('pairing_receipts','INSERT')
        AND has_table_privilege('device_credentials','INSERT')
        AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'users'::regclass
          AND tgname = 'retire_password_sessions' AND tgenabled IN ('O','A'))
        AS ok FROM pg_roles r WHERE rolname = current_user`;
    if (!identity?.ok) throw new Error();
    // Prove a shared database even when URLs point at different hosts,
    // proxies or cloned databases. Locks are random, nonblocking and
    // transaction-local. The normal service must itself be an RLS login.
    await runWithoutTenant("startup:pairing", () => tenantTx(async tx => {
      const a = randomInt(2147483647);
      const b = randomInt(2147483647);
      const [runtime] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT current_user = 'aicos_app' AND current_user = session_user
          AND row_security_active('public.pairing_sessions')
          AND row_security_active('public.device_credentials')
          AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
          AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit)
          AND pg_try_advisory_xact_lock(${a}::int, ${b}::int) AS ok
        FROM pg_roles r WHERE rolname = current_user`;
      if (!runtime?.ok) throw new Error();
      const [probe] = await db.$queryRaw<{ same: boolean }[]>`
        SELECT NOT pg_try_advisory_xact_lock(${a}::int, ${b}::int) AS same`;
      if (!probe?.same) throw new Error();
    }));
    const transaction: AuthorityTransaction = async action => {
      const tenantId = currentTenantId();
      if (!tenantId) throw new Error("Pairing requires tenant scope");
      return db.$transaction(async tx => {
        const [bound] = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT current_user = 'aicos_pairing' AND session_user = current_user
            AND set_config('app.tenant_id', ${tenantId}, true) = ${tenantId} AS ok`;
        if (!bound?.ok) throw new Error("Pairing scope unavailable");
        return action(tx);
        // A sign-out waits for the account row, which a Telegram job start holds for up to 20 seconds
        // (telegram/jobs.ts); Prisma's default of 5 would fail it. Connecting keeps the default limit.
      }, { timeout: env.DB_TX_TIMEOUT_MS });
    };
    configurePairingSessions(transaction, true);
    configureCredentialExecutor(transaction);
    return { transaction, disconnect };
  } catch {
    await disconnect();
    throw new Error("Pairing executor unavailable");
  }
}
