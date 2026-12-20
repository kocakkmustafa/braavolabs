-- Shared schema batch 2026-12-21 (migrations 20261221000000..0800): behaviour of
-- every new object, as the owner and as an RLS-subject role with the runtime
-- role's grants (pg_temp.q runs as rls_probe: NOSUPERUSER, NOBYPASSRLS, full DML,
-- exactly what app-role-setup.sql gives aicos_app). Rolled back.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(74);

-- ---- AJS-03 / MAL-01: agents.monthly_budget_usd ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update agents set monthly_budget_usd = 12.5 where id = 'rls-ag-a' returning 1) select count(*)::text from u$q$),
  '1', 'agent budget: tenant A sets its own agent budget');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update agents set monthly_budget_usd = 0 where id = 'rls-ag-a' returning 1) select count(*)::text from u$q$),
  '1', 'agent budget: 0 (paid calls OFF) is valid');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update agents set monthly_budget_usd = -1 where id = 'rls-ag-a' returning 1) select count(*)::text from u$q$),
  'ERR:23514', 'agent budget: a negative budget is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update agents set monthly_budget_usd = 1 where id = 'rls-ag-b' returning 1) select count(*)::text from u$q$),
  '0', 'agent budget: tenant A cannot set tenant B''s agent budget');

-- ---- ENT-10: external_connections.config_version ----
-- Fixture rows were inserted after the migration, so they already drew from the sequence.
CREATE TEMP TABLE cv(step text PRIMARY KEY, v bigint);
INSERT INTO cv SELECT 'start', config_version FROM external_connections WHERE id = 'rls-ec-a';
SELECT ok((SELECT v FROM cv WHERE step = 'start') > 1, 'config_version of a new row comes from the sequence (above legacy 1)');
UPDATE external_connections SET last_polled_at = now(), status = 'ACTIVE', cursor = 'c1', last_error = 'e' WHERE id = 'rls-ec-a';
SELECT is((SELECT config_version FROM external_connections WHERE id = 'rls-ec-a'), (SELECT v FROM cv WHERE step = 'start'), 'a poll does not move config_version');
UPDATE external_connections SET label = 'renamed' WHERE id = 'rls-ec-a';
INSERT INTO cv SELECT 'label', config_version FROM external_connections WHERE id = 'rls-ec-a';
SELECT ok((SELECT v FROM cv WHERE step = 'label') > (SELECT v FROM cv WHERE step = 'start'), 'a configuration change moves config_version');
UPDATE external_connections SET enabled = false WHERE id = 'rls-ec-a';
UPDATE external_connections SET enabled = true WHERE id = 'rls-ec-a';
SELECT ok((SELECT config_version FROM external_connections WHERE id = 'rls-ec-a') > (SELECT v FROM cv WHERE step = 'label') + 1,
  'disable and re-enable never returns to an old version');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update external_connections set config_version = 99 where id = 'rls-ec-a' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'config_version cannot be set by a caller');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update external_connections set base_url = 'https://other.invalid' where id = 'rls-ec-a' returning config_version) select (max(config_version) > 1)::text from u$q$),
  'true', 'the runtime role''s configuration change moves config_version (sequence usable by the role)');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into external_connections (id, tenant_id, platform, label, base_url, encrypted_credentials, updated_at, config_version)
     values ('rls-ec-x', 'rls-ta', 'GENERIC', 'c', 'https://example.invalid', 'x', now(), 7) returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'config_version cannot be chosen at insert');
INSERT INTO cv SELECT 'before-delete', config_version FROM external_connections WHERE id = 'rls-ec-b';
DELETE FROM external_connections WHERE id = 'rls-ec-b';
INSERT INTO external_connections (id, tenant_id, platform, label, base_url, encrypted_credentials, updated_at)
VALUES ('rls-ec-b', 'rls-tb', 'GENERIC', 'c', 'https://example.invalid', 'x', now());
SELECT isnt((SELECT config_version FROM external_connections WHERE id = 'rls-ec-b'), (SELECT v FROM cv WHERE step = 'before-delete'),
  'delete and re-insert under the same id never repeats a version');

-- ---- AJS-03: budget_alert_deliveries ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into budget_alert_deliveries (tenant_id, alert_id, user_id, outcome, updated_at)
     values ('rls-ta', 'alert-1', 'rls-u-a', 'sending', now()) returning 1) select count(*)::text from i$q$),
  '1', 'budget alert delivery: tenant A inserts its own delivery');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into budget_alert_deliveries (tenant_id, alert_id, user_id, outcome, updated_at)
     values ('rls-ta', 'alert-1', 'rls-u-a', 'retry', now()) returning 1) select count(*)::text from i$q$),
  'ERR:23505', 'budget alert delivery: one row per (alert, recipient)');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into budget_alert_deliveries (tenant_id, alert_id, user_id, outcome, updated_at)
     values ('rls-tb', 'alert-1', 'rls-u-b', 'sending', now()) returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'budget alert delivery: tenant A cannot write a tenant B row (recipient not visible, refused)');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update budget_alert_deliveries set attempts = 2, outcome = 'retry', updated_at = now() where alert_id = 'alert-1' returning 1) select count(*)::text from u$q$),
  '1', 'budget alert delivery: outcome and attempts advance');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update budget_alert_deliveries set attempts = 1 where alert_id = 'alert-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'budget alert delivery: attempts never go back');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into budget_alert_deliveries (tenant_id, alert_id, user_id, outcome, updated_at)
     values ('rls-ta', 'alert-2', 'rls-u-b', 'sending', now()) returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'budget alert delivery: the recipient must be a user of the row''s tenant');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update budget_alert_deliveries set outcome = 'accepted' where alert_id = 'alert-1' returning 1) select count(*)::text from u$q$),
  '1', 'budget alert delivery: accepted');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update budget_alert_deliveries set outcome = 'retry' where alert_id = 'alert-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'budget alert delivery: accepted is final (no second send)');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from budget_alert_deliveries where alert_id = 'alert-1' returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'budget alert delivery: no direct delete');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from budget_alert_deliveries$q$),
  '0', 'budget alert delivery: tenant B cannot read tenant A''s rows');

-- ---- MAL-01: usage_reports ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into usage_reports (tenant_id, call_id, binding, company_id, route, provider, model, reported_at, received_at)
     values ('rls-ta', 'call-1', 'b', 'rls-co-a', 'local', 'ollama', 'm', now(), '2000-01-01') returning (received_at > '2001-01-01'::timestamptz) as x) select bool_and(x)::text from i$q$),
  'true', 'usage report: tenant A inserts; received_at is database time');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into usage_reports (tenant_id, call_id, binding, company_id, route, provider, model, reported_at)
     values ('rls-ta', 'call-1', 'b', 'rls-co-a', 'local', 'ollama', 'm', now()) returning 1) select count(*)::text from i$q$),
  'ERR:23505', 'usage report: a redelivery of the same call id conflicts on the key');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into usage_reports (tenant_id, call_id, binding, company_id, route, provider, model, reported_at)
     values ('rls-ta', 'call-2', 'b', 'rls-co-a', 'provider-key', 'x', 'm', now()) returning 1) select count(*)::text from i$q$),
  'ERR:23514', 'usage report: unknown route refused');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update usage_reports set cost_micros = 5 where call_id = 'call-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'usage report: immutable after insert');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from usage_reports where call_id = 'call-1' returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'usage report: no direct delete');
-- A delete fired from a trigger on a temporary table (trigger depth 2) is refused as well.
CREATE TEMP TABLE zz_fire(i int);
CREATE FUNCTION pg_temp.zz_wipe() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN DELETE FROM public.usage_reports; RETURN NEW; END $f$;
CREATE TRIGGER zz_wipe AFTER INSERT ON zz_fire FOR EACH ROW EXECUTE FUNCTION pg_temp.zz_wipe();
SELECT throws_ok('INSERT INTO zz_fire VALUES (1)', 'P0001', 'retained ledger row',
  'usage report: a delete from a nested trigger is refused while the tenant exists');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from usage_reports$q$),
  '0', 'usage report: tenant B cannot read tenant A''s rows');

-- ---- EK1-04: conversations and conversation_calls ----
INSERT INTO conversations (id, tenant_id, owner_user_id) VALUES
  ('00000000-0000-4000-8000-00000000000a', 'rls-ta', 'rls-u-a'),
  ('00000000-0000-4000-8000-00000000000b', 'rls-tb', 'rls-u-b');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into conversation_calls (tenant_id, call_id, conversation_id, provider, model, state)
     values ('rls-ta', 'cc-1', '00000000-0000-4000-8000-00000000000a', 'p', 'm', 'open') returning 1) select count(*)::text from i$q$),
  '1', 'conversation call: opens on an open conversation');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into conversation_calls (tenant_id, call_id, conversation_id, provider, model, state)
     values ('rls-ta', 'cc-x', '00000000-0000-4000-8000-00000000000b', 'p', 'm', 'open') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'conversation call: cannot attach to another tenant''s conversation');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into conversation_calls (tenant_id, call_id, conversation_id, provider, model, state, actual_micros, closed_at)
     values ('rls-ta', 'cc-2', '00000000-0000-4000-8000-00000000000a', 'p', 'm', 'settled', 1, now()) returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'conversation call: must start open');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update conversation_calls set state = 'settled', actual_micros = 42, input_tokens = 3, output_tokens = 4, closed_at = now() where call_id = 'cc-1' returning 1) select count(*)::text from u$q$),
  '1', 'conversation call: settles once with the actual cost');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update conversation_calls set actual_micros = 1 where call_id = 'cc-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'conversation call: no edit after close');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update conversation_calls set state = 'open', actual_micros = null, closed_at = null where call_id = 'cc-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'conversation call: no reopen');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update conversations set closed_at = now() where tenant_id = 'rls-ta' returning 1) select count(*)::text from u$q$),
  '1', 'conversation: closes');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into conversation_calls (tenant_id, call_id, conversation_id, provider, model, state)
     values ('rls-ta', 'cc-3', '00000000-0000-4000-8000-00000000000a', 'p', 'm', 'open') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'conversation call: no new call on a closed conversation');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update conversations set closed_at = null where tenant_id = 'rls-ta' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'conversation: never reopens');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from conversation_calls where call_id = 'cc-1' returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'conversation call: no direct delete');

-- ---- AJS-10: telegram_links, telegram_updates, telegram_job_consents ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_links (tenant_id, id, bot_id, chat_id, sender_id, user_id, phone_session_id, verified_at, expires_at)
     values ('rls-ta', '00000000-0000-4000-8000-0000000000aa', '1001', '2002', '2002', 'rls-u-a', 'ps-f-a', now(), now() + interval '1 day') returning 1) select count(*)::text from i$q$),
  '1', 'telegram link: tenant A links its own user');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_links (tenant_id, bot_id, chat_id, sender_id, user_id, phone_session_id, verified_at, expires_at)
     values ('rls-ta', '1001', '2002', '2002', 'rls-u-a', 'ps-f-a', now(), now() + interval '1 day') returning 1) select count(*)::text from i$q$),
  'ERR:23505', 'telegram link: one live link per bot chat');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$with i as (insert into telegram_links (tenant_id, bot_id, chat_id, sender_id, user_id, phone_session_id, verified_at, expires_at)
     values ('rls-tb', '1001', '2002', '2002', 'rls-u-b', 'ps-x', now(), now() + interval '1 day') returning 1) select count(*)::text from i$q$),
  'ERR:23505', 'telegram link: the same bot chat cannot be live in two tenants');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_links (tenant_id, bot_id, chat_id, sender_id, user_id, phone_session_id, verified_at, expires_at)
     values ('rls-ta', '1001', '3003', '3003', 'rls-u-b', 'ps-x', now(), now() + interval '1 day') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'telegram link: the user must belong to the link''s tenant');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_updates (tenant_id, bot_id, update_id, link_id, chat_type, issued_at, message, operation, company_id)
     values ('rls-ta', '9999', 'u-9', '00000000-0000-4000-8000-0000000000aa', 'private', now(), 'x', 'STATUS', 'rls-co-a') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'telegram update: its bot must be the link''s bot');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_updates (tenant_id, bot_id, update_id, link_id, chat_type, issued_at, message, operation, company_id, task_id)
     values ('rls-ta', '1001', 'u-1', '00000000-0000-4000-8000-0000000000aa', 'private', now(), 'start the report', 'CREATE_JOB', 'rls-co-a', 'task-1') returning 1) select count(*)::text from i$q$),
  '1', 'telegram update: stored against the link');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_updates (tenant_id, bot_id, update_id, link_id, chat_type, issued_at, message, operation, company_id, consumed_at)
     values ('rls-ta', '1001', 'u-2', '00000000-0000-4000-8000-0000000000aa', 'private', now(), 'x', 'STATUS', 'rls-co-a', now()) returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'telegram update: cannot be stored already consumed');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_job_consents (tenant_id, link_id, bot_id, update_id, company_id, task_id, phone_user_id, phone_session_id, message_digest, plan_hash, confirmed_at, expires_at)
     values ('rls-ta', '00000000-0000-4000-8000-0000000000aa', '1001', 'u-1', 'rls-co-a', 'task-1', 'rls-u-a', 'ps-f-a', repeat('a', 64), 'v1:' || repeat('b', 64), now(), now() + interval '5 minutes') returning 1) select count(*)::text from i$q$),
  '1', 'telegram consent: stored for the update');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_job_consents (tenant_id, link_id, bot_id, update_id, company_id, task_id, phone_user_id, phone_session_id, message_digest, plan_hash, confirmed_at, expires_at)
     values ('rls-ta', '00000000-0000-4000-8000-0000000000aa', '1001', 'u-1', 'rls-co-a', 'task-1', 'rls-u-a', 'ps-f-a', repeat('a', 64), 'v1:' || repeat('b', 64), now(), now() + interval '5 minutes') returning 1) select count(*)::text from i$q$),
  'ERR:23505', 'telegram consent: one consent per update');
INSERT INTO telegram_updates (tenant_id, bot_id, update_id, link_id, chat_type, issued_at, message, operation, company_id, task_id)
VALUES ('rls-ta', '1001', 'u-3', '00000000-0000-4000-8000-0000000000aa', 'private', now(), 'other', 'CREATE_JOB', 'rls-co-a', 'task-3');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_job_consents (tenant_id, link_id, bot_id, update_id, company_id, task_id, phone_user_id, phone_session_id, message_digest, plan_hash, confirmed_at, expires_at)
     values ('rls-ta', '00000000-0000-4000-8000-0000000000aa', '1001', 'u-3', 'rls-co-a', 'task-OTHER', 'rls-u-a', 'ps-f-a', repeat('a', 64), 'v1:' || repeat('b', 64), now(), now() + interval '5 minutes') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'telegram consent: must name the update''s own task');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_job_consents (tenant_id, link_id, bot_id, update_id, company_id, task_id, phone_user_id, phone_session_id, message_digest, plan_hash, confirmed_at, expires_at)
     values ('rls-ta', '00000000-0000-4000-8000-0000000000aa', '1001', 'u-3', 'rls-co-a', 'task-3', 'rls-u-b', 'ps-f-a', repeat('a', 64), 'v1:' || repeat('b', 64), now(), now() + interval '5 minutes') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'telegram consent: the confirming phone user must be the linked account');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into telegram_job_consents (tenant_id, link_id, bot_id, update_id, company_id, task_id, phone_user_id, phone_session_id, message_digest, plan_hash, confirmed_at, expires_at)
     values ('rls-ta', '00000000-0000-4000-8000-0000000000aa', '1001', 'u-3', 'rls-co-a', 'task-3', 'rls-u-a', 'ps-other', repeat('a', 64), 'v1:' || repeat('b', 64), now(), now() + interval '5 minutes') returning 1) select count(*)::text from i$q$),
  'ERR:P0001', 'telegram consent: the confirming phone session must be the linked one');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into budget_alert_deliveries (tenant_id, alert_id, user_id, outcome, updated_at)
     values ('rls-ta', 'alert-3', 'rls-u-a', 'abandoned', now()) returning 1) select count(*)::text from i$q$),
  '1', 'budget alert delivery: the drain''s abandoned outcome is stored');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update telegram_updates set consumed_at = now(), outcome = 'started' where update_id = 'u-1' returning 1) select count(*)::text from u$q$),
  '1', 'telegram update: consumed once with an outcome');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update telegram_updates set consumed_at = now() + interval '1 second' where update_id = 'u-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'telegram update: consumption cannot be moved');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update telegram_updates set message = 'other text' where update_id = 'u-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'telegram update: the verified message never changes');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update telegram_job_consents set consumed_at = now() where update_id = 'u-1' returning 1) select count(*)::text from u$q$),
  '1', 'telegram consent: consumed once');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update telegram_job_consents set consumed_at = null where update_id = 'u-1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'telegram consent: consumption cannot be undone');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from telegram_links returning 1) select count(*)::text from d$q$),
  'ERR:P0001', 'telegram link: no direct delete');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$select (select count(*) from telegram_links) + (select count(*) from telegram_updates) + (select count(*) from telegram_job_consents)$q$),
  '0', 'telegram: tenant B cannot read tenant A''s rows');

-- ---- EKP-08: lock_ordered_review_signer ----
-- Pairing facts are seeded as the owner with triggers off (the issuer path is not under test).
SET LOCAL session_replication_role = replica;
INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
  ('ps-o-a', 'rls-ta', 'rls-u-a', 'owner', now() - interval '1 minute', now() + interval '1 hour'),
  ('ps-f-a', 'rls-ta', 'rls-u-a', 'phone', now() - interval '1 minute', now() + interval '1 hour');
INSERT INTO pairing_intents (id, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id,
  public_key, created_at, decision, claimed_at)
VALUES (repeat('1', 64), 'rls-ta', 'rls-u-a', 'ps-o-a', 'ps-f-a', repeat('2', 64), 'dev-a', 'key-a',
  '04' || repeat('3', 128), now() - interval '1 minute', 'APPROVE', now() - interval '1 minute');
INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id,
  authorized_at, valid_until, enrolled_at, delegation_id)
VALUES ('04' || repeat('3', 128), 'rls-ta', 'rls-u-a', 'ps-o-a', 'ps-f-a', repeat('2', 64), 'dev-a', 'key-a',
  now() - interval '1 minute', now(), now() - interval '1 minute', repeat('1', 64));
SET LOCAL session_replication_role = origin;

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  'ERR:42501', 'signer lookup: no EXECUTE without the explicit grant (no PUBLIC)');
GRANT EXECUTE ON FUNCTION lock_ordered_review_signer(text,text,text,text) TO rls_probe;
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select public_key || '|' || session_id || '|' || device_id || '|' || key_id from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '04' || repeat('3', 128) || '|ps-o-a|dev-a|key-a', 'signer lookup: the live key with its owner session');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: nothing when another tenant is bound');
SELECT is(pg_temp.q(NULL, 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: nothing without a bound tenant');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-b', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: another user never gets this key');
SET LOCAL session_replication_role = replica;
UPDATE pairing_intents SET decision = 'DENY' WHERE id = repeat('1', 64);
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: nothing when the delegation intent is not APPROVE');
SET LOCAL session_replication_role = replica;
UPDATE pairing_intents SET decision = 'APPROVE' WHERE id = repeat('1', 64);
UPDATE device_credentials SET revoked_at = now() WHERE key_id = 'key-a';
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: nothing for a revoked credential');
SET LOCAL session_replication_role = replica;
UPDATE device_credentials SET revoked_at = NULL WHERE key_id = 'key-a';
UPDATE pairing_sessions SET expires_at = now() - interval '1 second', authenticated_at = now() - interval '2 minutes' WHERE id = 'ps-o-a';
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: nothing when the owner session has expired');
SET LOCAL session_replication_role = replica;
UPDATE pairing_sessions SET expires_at = now() + interval '1 hour' WHERE id = 'ps-o-a';
SET LOCAL session_replication_role = origin;
UPDATE pairing_sessions SET revoked_at = now() WHERE id = 'ps-f-a';
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select count(*)::text from lock_ordered_review_signer('rls-ta', 'rls-u-a', 'dev-a', 'key-a')$q$),
  '0', 'signer lookup: nothing once the phone session is revoked');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select count(*)::text from pairing_sessions$q$),
  '0', 'signer lookup: the runtime role still cannot read pairing sessions directly');

-- ---- MOB-02: consume_execution_grant and its consumption key ----
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(consume_execution_grant('rls-ta','rls-u-a','p16_x','{}',gen_random_uuid(),gen_random_uuid())::text, 'null')$q$),
  'ERR:42501', 'execution grant: no EXECUTE for a non-pairing role (no PUBLIC)');
GRANT EXECUTE ON FUNCTION consume_execution_grant(text,text,text,text,uuid,uuid) TO rls_probe;
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$select coalesce(consume_execution_grant('rls-ta','rls-u-a','p16_x','{}',gen_random_uuid(),gen_random_uuid())::text, 'null')$q$),
  'null', 'execution grant: refuses any session that is not aicos_pairing');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into execution_grant_consumptions (effect_id, tenant_id, approval_id) values (gen_random_uuid(), 'rls-ta', 'p16_y') returning 1) select count(*)::text from i$q$),
  'ERR:42501', 'execution grant: the consumption key is not writable outside the definer');
INSERT INTO execution_assignments (id, tenant_id, user_id, run_id, step_id, attempt, session_id, revision, computer_id, connection_id, expires_at)
VALUES ('00000000-0000-4000-8000-0000000000e1', 'rls-ta', 'rls-u-a', 'rls-ru-a', 'rls-rs-a', now(), gen_random_uuid(), 1, gen_random_uuid(), gen_random_uuid(), now() + interval '1 hour');
INSERT INTO execution_effects (id, tenant_id, assignment_id, effect_hash)
VALUES ('00000000-0000-4000-8000-0000000000f1', 'rls-ta', '00000000-0000-4000-8000-0000000000e1', repeat('c', 64));
INSERT INTO execution_grant_consumptions (effect_id, tenant_id, approval_id)
VALUES ('00000000-0000-4000-8000-0000000000f1', 'rls-ta', 'p16_owner');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select count(*)::text from execution_grant_consumptions$q$),
  '0', 'execution grant: the consumption key is not readable outside the definer');
SELECT throws_ok($q$INSERT INTO execution_grant_consumptions (effect_id, tenant_id, approval_id)
  VALUES ('00000000-0000-4000-8000-0000000000f1', 'rls-ta', 'p16_other')$q$, '23505', NULL,
  'execution grant: one consumed grant per effect');

SELECT * FROM finish();
ROLLBACK;
