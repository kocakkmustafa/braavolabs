-- Shared schema batch 4, second part, 2026-12-22 (migrations 20261222110000..0500):
-- behaviour as an RLS-subject role with the runtime role's grants (pg_temp.q runs
-- as rls_probe). Rolled back. The copy of existing connector spend happens at
-- migration time; here only what the triggers do from then on.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT plan(57);
-- One data-changing statement as the runtime role; answers the number of rows.
CREATE FUNCTION pg_temp.n(tenant text, sql text) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q(tenant, 'legacy', 'with x as (' || sql || ' returning 1) select count(*)::text from x') $f$;

-- ---- ENT-07: webhook_credentials ----
CREATE FUNCTION pg_temp.cred(tenant text, co text, kind text, slot text, sealed text DEFAULT 'v1') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into webhook_credentials (tenant_id, company_id, kind, slot, sealed, set_by, epoch, set_at)
    values ('rls-ta', %L, %L, %L, %L, 'rls-u-a', 77, '2020-01-01')$q$, co, kind, slot, sealed)) $f$;
CREATE FUNCTION pg_temp.state() RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q('rls-ta', 'legacy', $q$select epoch::text || ':' || coalesce(sealed, '-') || ':' || (revoked_at is not null)::text || ':' || coalesce(revoked_by, '-')
    from webhook_credentials where slot = 'github'$q$) $f$;
SELECT is(pg_temp.cred('rls-ta', 'rls-co-a', 'intake_source', 'github'), '1', 'credential: a source grant is stored');
SELECT is(pg_temp.state(), '1:v1:false:-', 'credential: starts at epoch 1 whatever the caller sends');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select (set_at > now() - interval '1 minute')::text from webhook_credentials$q$), 'true', 'credential: the date is database time');
SELECT is(pg_temp.cred('rls-ta', 'rls-co-a', 'intake_source', 'github', 'v2'), 'ERR:23505', 'credential: one row per company, kind and slot');
SELECT is(pg_temp.cred('rls-ta', 'rls-co-a', 'provider_signature', 'stripe:invoice.paid'), '1', 'credential: a provider slot may name an event');
SELECT is(pg_temp.cred('rls-ta', 'rls-co-b', 'intake_source', 'jira'), 'ERR:P0001', 'credential: another tenant''s company is refused');
SELECT is(pg_temp.cred('rls-tb', 'rls-co-a', 'intake_source', 'jira') LIKE 'ERR:%', true, 'credential: tenant B cannot write tenant A''s');
SELECT is((SELECT count(*)::int FROM unnest(ARRAY['', 'GitHub', 'git hub', 'stripe:', E'stripe:a\nb', 'stripe:' || repeat('a', 101)]) s
  WHERE pg_temp.cred('rls-ta', 'rls-co-a', 'intake_source', s) <> 'ERR:23514'), 0, 'credential: malformed slots are refused');
SELECT is(pg_temp.cred('rls-ta', 'rls-co-a', 'email', 'x'), 'ERR:23514', 'credential: an unknown kind is refused (email consent is not built)');
SELECT is(pg_temp.n('rls-ta', $q$insert into webhook_credentials (tenant_id, company_id, kind, slot, set_by) values ('rls-ta','rls-co-a','intake_source','slack','rls-u-a')$q$),
  'ERR:P0001', 'credential: a new row needs a value');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set sealed = 'v2', set_by = 'rls-u-a' where slot = 'github'$q$), '1', 'credential: rotate');
SELECT is(pg_temp.state(), '2:v2:false:-', 'credential: a rotation raises the epoch');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set sealed = 'v2' where slot = 'github'$q$), 'ERR:P0001', 'credential: an unchanged value is not a rotation');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set epoch = 1 where slot = 'github'$q$), 'ERR:P0001', 'credential: the epoch cannot be set back');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set revoked_by = 'rls-u-a' where slot = 'github'$q$), 'ERR:P0001', 'credential: a revoke must clear the value');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set sealed = null where slot = 'github'$q$), 'ERR:P0001', 'credential: a revoke names who did it');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set sealed = null, revoked_by = 'rls-u-a' where slot = 'github'$q$), '1', 'credential: revoke');
SELECT is(pg_temp.state(), '3:-:true:rls-u-a', 'credential: a revoke raises the epoch and destroys the value');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set sealed = null, revoked_by = 'x' where slot = 'github'$q$), 'ERR:P0001', 'credential: revoked once');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set sealed = 'v3', set_by = 'rls-u-a' where slot = 'github'$q$), '1', 'credential: set again');
SELECT is(pg_temp.state(), '4:v3:false:-', 'credential: the epoch goes on, never back');
SELECT is(pg_temp.n('rls-ta', $q$update webhook_credentials set slot = 'jira', sealed = 'v9' where slot = 'github'$q$), 'ERR:P0001', 'credential: a value cannot move to another slot');
SELECT is(pg_temp.n('rls-ta', 'delete from webhook_credentials'), 'ERR:P0001', 'credential: no delete while the company exists');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from webhook_credentials$q$), '0', 'credential: tenant B sees none');

-- ---- MAL-01: spend_session_holds ----
UPDATE companies SET status = 'ACTIVE';
CREATE FUNCTION pg_temp.hold(tenant text, call text, co text DEFAULT NULL, kind text DEFAULT 'research', payer text DEFAULT 'tenant', maximum bigint DEFAULT 100, state text DEFAULT 'open')
RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.n(tenant, format($q$insert into spend_session_holds (tenant_id, call_id, binding, company_id, session_kind, session_id, model, key_source, payer, maximum, state, created_at)
    values ('rls-ta', %L, 'b', %L, %L, 's', 'm', %L, %L, %s, %L, '2020-01-01')$q$, call, co, kind, payer, payer, maximum, state)) $f$;
SELECT is(pg_temp.hold('rls-ta', 'h1'), '1', 'hold: a session without a company');
SELECT is(pg_temp.hold('rls-ta', 'h2', 'rls-co-a', 'compare'), '1', 'hold: a session of a company');
SELECT is(pg_temp.hold('rls-ta', 'h1'), 'ERR:23505', 'hold: one per call');
SELECT is(pg_temp.hold('rls-ta', 'hx', 'rls-co-b'), 'ERR:P0001', 'hold: another tenant''s company is refused');
SELECT is(pg_temp.hold('rls-tb', 'hx') LIKE 'ERR:%', true, 'hold: tenant B cannot write tenant A''s');
SELECT is(pg_temp.hold('rls-ta', 'hx', NULL, 'run'), 'ERR:23514', 'hold: only the three run-less kinds');
SELECT is(pg_temp.hold('rls-ta', 'hx', NULL, 'research', 'platform'), 'ERR:23514', 'hold: customer key only');
SELECT is(pg_temp.hold('rls-ta', 'hx', NULL, 'research', 'tenant', 0), 'ERR:23514', 'hold: a positive maximum');
SELECT is(pg_temp.hold('rls-ta', 'hx', NULL, 'research', 'tenant', 1, 'cancelled'), 'ERR:P0001', 'hold: starts open');
SELECT is(pg_temp.q('rls-ta', 'legacy', $q$select bool_and(created_at > now() - interval '1 minute')::text from spend_session_holds$q$), 'true', 'hold: the date is database time');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set maximum = 1 where call_id = 'h1'$q$), 'ERR:P0001', 'hold: the maximum never changes');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set state = 'settled', actual = 1, maximum = 1 where call_id = 'h1'$q$), 'ERR:P0001', 'hold: also not while settling');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set state = 'settled' where call_id = 'h1'$q$), 'ERR:23514', 'hold: settling needs the actual amount');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set state = 'settled', actual = 130 where call_id = 'h1'$q$), '1', 'hold: settles once, also above the maximum');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set state = 'cancelled', actual = null where call_id = 'h1'$q$), 'ERR:P0001', 'hold: a settled hold is final');
SELECT is(pg_temp.n('rls-ta', $q$update spend_session_holds set state = 'cancelled' where call_id = 'h2'$q$), '1', 'hold: cancels');
SELECT is(pg_temp.n('rls-ta', 'delete from spend_session_holds'), 'ERR:P0001', 'hold: no delete while the tenant exists');
SELECT is(pg_temp.q('rls-tb', 'legacy', $q$select count(*)::text from spend_session_holds$q$), '0', 'hold: tenant B sees none');

-- ---- ENT-06: tenant_connector_spend ----
INSERT INTO connectors (id, slug, name, vendor, description, mcp_server_url, updated_at) VALUES ('rls-k', 'rls-k', 'K', 'v', 'd', 'https://x.example.invalid', now());
SELECT is(pg_temp.n('rls-ta', $q$insert into tenant_connectors (id, tenant_id, connector_id, encrypted_credentials, spend_usd, updated_at) values ('rls-i-a','rls-ta','rls-k','x',2.50,now())$q$),
  '1', 'connector spend: today''s install statement works');
SELECT is(pg_temp.n('rls-tb', $q$insert into tenant_connectors (id, tenant_id, connector_id, encrypted_credentials, updated_at) values ('rls-i-b','rls-tb','rls-k','x',now())$q$), '1', 'connector spend: a second tenant');
CREATE FUNCTION pg_temp.spent() RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.q('rls-ta', 'legacy', $q$select string_agg(installation_id || '=' || spend_usd, ',') from tenant_connector_spend$q$) $f$;
SELECT is(pg_temp.spent(), 'rls-i-a=2.500000', 'connector spend: every install gets its row, a tenant sees its own only');
SELECT is(pg_temp.n('rls-ta', $q$update tenant_connectors set spend_usd = spend_usd + 1.25 where id = 'rls-i-a'$q$), '1', 'connector spend: old code still writes the old column');
SELECT is(pg_temp.spent(), 'rls-i-a=3.750000', 'connector spend: and the difference is carried over');
CREATE TEMP TABLE install_before AS SELECT xmin::text AS x, ctid::text AS c FROM tenant_connectors WHERE id = 'rls-i-a';
SELECT is(pg_temp.n('rls-ta', $q$update tenant_connector_spend set spend_usd = spend_usd + 1 where installation_id = 'rls-i-a'$q$), '1', 'connector spend: new code writes the new table');
SELECT is((SELECT count(*)::int FROM tenant_connectors t, install_before b WHERE t.id = 'rls-i-a' AND t.ctid::text = b.c), 1,
  'connector spend: without a new version of the install row (the authority hash input)');
SELECT is(pg_temp.n('rls-ta', $q$update tenant_connectors set spend_usd = spend_usd + 0.25 where id = 'rls-i-a'$q$), '1', 'connector spend: old code again');
SELECT is(pg_temp.spent(), 'rls-i-a=5.000000', 'connector spend: both ways of writing add up');
SELECT is(pg_temp.n('rls-ta', $q$update tenant_connector_spend set installation_id = 'rls-i-b'$q$), 'ERR:P0001', 'connector spend: a row cannot move to another install');
SELECT is(pg_temp.n('rls-ta', $q$delete from tenant_connector_spend$q$), 'ERR:P0001', 'connector spend: a cap cannot be started over by deleting the row');
SELECT is(pg_temp.n('rls-ta', $q$insert into tenant_connector_spend (installation_id, tenant_id) values ('rls-i-b','rls-ta')$q$), 'ERR:P0001', 'connector spend: no row for another tenant''s install');
SELECT is(pg_temp.n('rls-ta', $q$delete from tenant_connectors where id = 'rls-i-a'$q$), '1', 'connector spend: uninstalling still works');

-- Everything leaves with its owner.
DELETE FROM companies WHERE id = 'rls-co-a';
SELECT is((SELECT count(*)::int FROM webhook_credentials) + (SELECT count(*)::int FROM tenant_connector_spend WHERE tenant_id = 'rls-ta'), 0,
  'company and install deletion remove their rows');
DELETE FROM tenants WHERE id = 'rls-ta';
SELECT is((SELECT count(*)::int FROM spend_session_holds), 0, 'tenant deletion removes its holds');
SELECT * FROM finish();
ROLLBACK;
