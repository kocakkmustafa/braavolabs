-- Shared schema batch 4, 2026-12-22 (migrations 20261222100100, 0400, 0500):
-- behaviour as an RLS-subject role with the runtime role's grants (pg_temp.q runs
-- as rls_probe). Rolled back. Everything that needs a real aicos_pairing login
-- (0000, 0200, 0300) is in packages/api/src/__tests__/db/schema-batch-4.db.test.ts.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(54);

-- ---- ONY-06: a revoke ends the saved permissions of its own user only ----
INSERT INTO users (id, tenant_id, email, role, updated_at) VALUES
  ('rls-u-a2', 'rls-ta', 'rls-a2@example.invalid', 'OWNER', now()),
  ('rls-u-a3', 'rls-ta', 'rls-a3@example.invalid', 'ADMIN', now()),
  ('rls-u-b2', 'rls-tb', 'rls-b2@example.invalid', 'OWNER', now());

SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select permission_revoke_epoch('rls-u-a')::text$q$),
  'ERR:42501', 'counter: no EXECUTE without the explicit grant (no PUBLIC)');
GRANT EXECUTE ON FUNCTION permission_revoke_epoch(text) TO rls_probe;

-- One statement per saved permission, as today's code writes them (no revoke_epoch).
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into scoped_permissions (decision_id, tenant_id, user_id, scope_hash, duration, surface, expires_at)
     values ('a1','rls-ta','rls-u-a',repeat('a',64),'always','cli',now()+interval '1 day'), ('a2','rls-ta','rls-u-a',repeat('a',64),'task','cli',now()+interval '1 day'),
            ('c1','rls-ta','rls-u-a2',repeat('a',64),'always','cli',now()+interval '1 day') returning revoke_epoch) select string_agg(revoke_epoch::text, ',') from i$q$),
  '1,1,1', 'grant: code that does not know the column gets the current counter');
SELECT is(pg_temp.q('rls-tb', 'legacy',
  $q$with i as (insert into scoped_permissions (decision_id, tenant_id, user_id, scope_hash, duration, surface, expires_at)
     values ('b1','rls-tb','rls-u-b',repeat('a',64),'always','cli',now()+interval '1 day') returning revoke_epoch) select revoke_epoch::text from i$q$),
  '1', 'grant: tenant B has its own counter');

-- The predicate the consumer uses: live row whose stamp equals the user's counter.
CREATE FUNCTION pg_temp.live(tenant text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, 'legacy', $q$select coalesce(string_agg(decision_id, ',' order by decision_id), 'none') from scoped_permissions
    where revoked_at is null and revoke_epoch = permission_revoke_epoch(user_id)$q$) $f$;
SELECT is(pg_temp.live('rls-ta'), 'a1,a2,c1', 'before any revoke every saved permission of the tenant works');
INSERT INTO permission_policy_epochs (tenant_id) VALUES ('rls-ta'), ('rls-tb') ON CONFLICT DO NOTHING;
CREATE TEMP TABLE policy_before AS SELECT tenant_id, epoch FROM permission_policy_epochs;

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update scoped_permissions set revoked_at = now() where decision_id = 'a1' and user_id = 'rls-u-a' returning 1) select count(*)::text from u$q$),
  '1', 'user A revokes one saved permission');
SELECT is(pg_temp.live('rls-ta'), 'c1',
  'user A''s other saved permission stops, the other user''s in the same tenant still works');
SELECT is(pg_temp.live('rls-tb'), 'b1', 'another tenant is not touched');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select permission_revoke_epoch('rls-u-a')::text || ',' || permission_revoke_epoch('rls-u-a2')::text$q$),
  '2,1', 'only the revoking user''s counter moved');
SELECT is((SELECT count(*)::int FROM policy_before b JOIN permission_policy_epochs p USING (tenant_id) WHERE p.epoch = b.epoch), 2,
  'the tenant-wide policy epoch does not move on a revoke');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update scoped_permissions set revoked_at = now() where decision_id = 'a1' returning 1) select count(*)::text from u$q$),
  '1', 'revoking the same permission again is accepted');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select permission_revoke_epoch('rls-u-a')::text$q$), '2', 'but does not move the counter again');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update scoped_permissions set expires_at = now() where decision_id = 'c1' returning 1) select count(*)::text from u$q$),
  '1', 'another change of a permission is not a revoke');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select permission_revoke_epoch('rls-u-a2')::text$q$), '1', 'and moves no counter');

SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into scoped_permissions (decision_id, tenant_id, user_id, scope_hash, duration, surface, expires_at)
     values ('a3','rls-ta','rls-u-a',repeat('a',64),'always','cli',now()+interval '1 day') returning revoke_epoch) select revoke_epoch::text from i$q$),
  '2', 'a permission granted after the revoke carries the new counter');
SELECT is(pg_temp.live('rls-ta'), 'a3,c1', 'and works');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into scoped_permissions (decision_id, tenant_id, user_id, scope_hash, duration, surface, expires_at, revoke_epoch)
     values ('a4','rls-ta','rls-u-a',repeat('a',64),'always','cli',now()+interval '1 day', 99) returning revoke_epoch) select revoke_epoch::text from i$q$),
  '2', 'a caller cannot choose the stamp');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update scoped_permissions set revoke_epoch = 2 where decision_id = 'a2' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'a stopped permission cannot be stamped back to life');

SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select coalesce(permission_revoke_epoch('rls-u-a')::text, 'NULL')$q$), 'NULL', 'counter: another tenant''s user is refused');
SELECT is(pg_temp.q(NULL, 'legacy', $q$select coalesce(permission_revoke_epoch('rls-u-a')::text, 'NULL')$q$), 'NULL', 'counter: refused without a bound tenant');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select coalesce(permission_revoke_epoch('nobody')::text, 'NULL')$q$), 'NULL', 'counter: an unknown user is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select coalesce(permission_revoke_epoch(NULL)::text, 'NULL')$q$), 'NULL', 'counter: no user is refused');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select permission_revoke_epoch('rls-u-a3')::text$q$), '1', 'counter: a user without a row starts at 1');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with i as (insert into permission_revoke_epochs (tenant_id, user_id, epoch) values ('rls-ta','rls-u-a',9) returning 1) select count(*)::text from i$q$),
  'ERR:42501', 'counter: no direct insert by the runtime role');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with u as (update permission_revoke_epochs set epoch = 1 returning 1) select count(*)::text from u$q$), '0', 'counter: no direct update by the runtime role');
SELECT is(pg_temp.q('rls-ta', 'legacy',
  $q$with d as (delete from permission_revoke_epochs returning 1) select count(*)::text from d$q$), '0', 'counter: no direct delete by the runtime role');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from permission_revoke_epochs where tenant_id = 'rls-ta'$q$), '0', 'counter: tenant B cannot read tenant A''s');

-- ---- AJS-10: the webhook finds the tenant of a chat, and may do nothing else ----
INSERT INTO telegram_links (tenant_id, bot_id, chat_id, sender_id, user_id, phone_session_id, verified_at, expires_at) VALUES
  ('rls-ta', '7001', '11', '11', 'rls-u-a', 'ps-a', now(), now() + interval '5 minutes'),
  ('rls-tb', '7001', '22', '22', 'rls-u-b', 'ps-b', now(), now() + interval '5 minutes');
CREATE FUNCTION pg_temp.sys(sql text) RETURNS text LANGUAGE sql AS $f$ SELECT pg_temp.q(NULL, 'legacy', sql, true) $f$;
SELECT is(pg_temp.sys($q$select string_agg(tenant_id, ',' order by tenant_id) from telegram_links$q$), 'rls-ta,rls-tb', 'telegram: system scope finds the tenant of a chat');
SELECT is(pg_temp.q(NULL, 'legacy', $q$select count(*)::text from telegram_links$q$), '0', 'telegram: no scope at all finds nothing');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select string_agg(tenant_id, ',') from telegram_links$q$), 'rls-ta', 'telegram: a tenant sees its own links only');
SELECT is(pg_temp.sys($q$with u as (update telegram_links set revoked_at = now() returning 1) select count(*)::text from u$q$), '0', 'telegram: system scope cannot revoke a link');
SELECT is(pg_temp.sys($q$with d as (delete from telegram_links returning 1) select count(*)::text from d$q$), '0', 'telegram: system scope cannot delete a link');
SELECT is(pg_temp.sys($q$with i as (insert into telegram_links (tenant_id, bot_id, chat_id, sender_id, user_id, phone_session_id, verified_at, expires_at)
  values ('rls-ta','7001','33','33','rls-u-a','ps-a',now(),now() + interval '5 minutes') returning 1) select count(*)::text from i$q$), 'ERR:42501', 'telegram: system scope cannot create a link');
SELECT is(pg_temp.sys($q$select count(*)::text from telegram_updates$q$), '0', 'telegram: system scope opens no other Telegram table');

-- ---- ONY-09: tenant_egress_rules ----
CREATE FUNCTION pg_temp.rule(tenant text, id text, by_user text, origin text, prefix text DEFAULT '/', methods text DEFAULT '{GET}', purpose text DEFAULT 'llm')
RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, 'legacy', format(
    $q$with i as (insert into tenant_egress_rules (id, tenant_id, purpose, origin, path_prefix, methods, approved_by)
       values (%L, 'rls-ta', %L, %L, %L, %L, %L) returning 1) select count(*)::text from i$q$, id, purpose, origin, prefix, methods, by_user)) $f$;
SELECT is(pg_temp.rule('rls-ta', 'r1', 'rls-u-a2', 'https://api.example.com', '/v1', '{GET,POST}'), '1', 'egress: an owner approves a destination');
SELECT is(pg_temp.rule('rls-ta', 'r2', 'rls-u-a2', 'https://api.example.com', '/v1'), 'ERR:23505', 'egress: one live rule per purpose, origin and path');
SELECT is(pg_temp.rule('rls-ta', 'r3', 'rls-u-a3', 'https://api2.example.com'), 'ERR:P0001', 'egress: an admin cannot approve');
SELECT is(pg_temp.rule('rls-ta', 'r3', 'rls-u-b2', 'https://api2.example.com'), 'ERR:P0001', 'egress: another tenant''s owner cannot approve');
SELECT is(pg_temp.rule('rls-tb', 'r3', 'rls-u-b2', 'https://api2.example.com') LIKE 'ERR:%', true, 'egress: tenant B cannot write tenant A''s rules');
SELECT is((SELECT count(*)::int FROM unnest(ARRAY['http://api.example.com', 'https://API.example.com', 'https://api.example.com/', 'https://api.example.com:8443',
    'https://10.0.0.1', 'https://[::1]', 'https://localhost', 'https://u@api.example.com', 'https://*.example.com', 'https://api..example.com', 'https://example.com.',
    E'https://api.example.com\n', 'https://-a.example.com', 'https://0x7f.1']) o
    WHERE pg_temp.rule('rls-ta', 'rx', 'rls-u-a2', o) <> 'ERR:23514'), 0, 'egress: only a plain https origin with a DNS name');
SELECT is((SELECT count(*)::int FROM unnest(ARRAY['', 'v1', '/a?b', '/a#b', '/a\b', '/a b', E'/a\tb', '/a/../b', '/..', '/.', '/./a', '/a%2Fb', '/%2e%2e/a', '/a%5cb',
    '/' || repeat('a', 512)]) x
    WHERE pg_temp.rule('rls-ta', 'rx', 'rls-u-a2', 'https://p.example.com', x) <> 'ERR:23514'), 0, 'egress: no path that can be read two ways');
SELECT is(pg_temp.rule('rls-ta', 'r4', 'rls-u-a2', 'https://p.example.com', '/a.b/..c/v1.0'), '1', 'egress: dots inside a segment are fine');
SELECT is((SELECT count(*)::int FROM unnest(ARRAY['{}', '{PUT}', '{GET,DELETE}', '{get}', '{GET,GET,POST}', '{{GET},{POST}}', '{NULL}']) m
    WHERE pg_temp.rule('rls-ta', 'rx', 'rls-u-a2', 'https://m.example.com', '/', m) <> 'ERR:23514'), 0, 'egress: only GET and POST');
SELECT is(pg_temp.rule('rls-ta', 'rx', 'rls-u-a2', 'https://m.example.com', '/', '{GET}', 'other'), 'ERR:23514', 'egress: only a known purpose');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with i as (insert into tenant_egress_rules (id, tenant_id, purpose, origin, path_prefix, methods, approved_by, approved_at)
  values ('r5','rls-ta','sso','https://s.example.com','/','{GET}','rls-u-a2','2020-01-01') returning approved_at) select (approved_at > now() - interval '1 minute')::text from i$q$),
  'true', 'egress: the approval date is database time');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from tenant_egress_rules$q$), '0', 'egress: tenant B sees none');
SELECT is(pg_temp.sys($q$select count(*)::text from tenant_egress_rules$q$), '0', 'egress: system scope sees none');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with u as (update tenant_egress_rules set origin = 'https://evil.example.com' where id = 'r1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'egress: an approval never moves to another destination');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with u as (update tenant_egress_rules set revoked_at = now() where id = 'r1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'egress: a revocation names who did it');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with u as (update tenant_egress_rules set revoked_at = now(), revoked_by = 'rls-u-b2' where id = 'r1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'egress: another tenant''s user cannot be the revoker');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with u as (update tenant_egress_rules set revoked_at = now(), revoked_by = 'rls-u-a3' where id = 'r1' returning 1) select count(*)::text from u$q$),
  '1', 'egress: a rule is revoked once');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with u as (update tenant_egress_rules set revoked_at = null, revoked_by = null where id = 'r1' returning 1) select count(*)::text from u$q$),
  'ERR:P0001', 'egress: and never comes back');
SELECT is(pg_temp.rule('rls-ta', 'r6', 'rls-u-a2', 'https://api.example.com', '/v1'), '1', 'egress: the same destination needs a new approval');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$with d as (delete from tenant_egress_rules returning 1) select count(*)::text from d$q$), 'ERR:P0001', 'egress: no delete while the tenant exists');

-- Both new tables leave with their tenant.
DELETE FROM tenants WHERE id = 'rls-ta';
SELECT is((SELECT count(*)::int FROM tenant_egress_rules) + (SELECT count(*)::int FROM permission_revoke_epochs WHERE tenant_id = 'rls-ta'), 0,
  'deleting the tenant removes its rules and counters');
SELECT * FROM finish();
ROLLBACK;
