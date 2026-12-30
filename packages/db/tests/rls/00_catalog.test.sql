-- Structural guarantees of the tenant-policy catalog as it stands today (no
-- fixtures needed). A new table must be classified on purpose: it either gets
-- the tenant policy or is added to the documented list below.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
SELECT plan(58);

SELECT has_function('public', 'current_tenant_id', ARRAY[]::text[], 'current_tenant_id() exists');

-- Tables deliberately WITHOUT a tenant policy: global catalogs, system-only
-- ledgers and referrals (looked up across tenants by design).
SELECT is(
  (SELECT array_agg(c.relname::text ORDER BY c.relname) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      AND c.relname <> '_prisma_migrations' AND NOT c.relrowsecurity),
  ARRAY['bench_runs', 'bench_suites', 'company_templates', 'connectors',
        'erasure_tombstones', 'iap_webhook_deliveries', 'push_token_fences', 'referrals',
        'skill_packages', 'skill_publishers', 'skill_reports', 'skill_revocations',
        'skill_versions', 'stripe_webhook_events', 'subscription_ends'],
  'the set of tables without RLS is exactly the documented list');

-- Anything that carries a tenant or company reference is under RLS.
SELECT is(
  (SELECT array_agg(c.relname::text ORDER BY c.relname)
     FROM information_schema.columns k
     JOIN pg_class c ON c.relname = k.table_name AND c.relnamespace = 'public'::regnamespace
    WHERE k.table_schema = 'public' AND k.column_name IN ('tenant_id', 'company_id')
      AND c.relkind = 'r' AND NOT c.relrowsecurity),
  NULL::text[],
  'no table with a tenant_id or company_id column is without RLS');

-- Default is one tenant_rls policy. BRA-359 tenants and BRA-437 device pairing
-- instead have exact per-command policy sets pinned below.
SELECT is((SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
             AND c.relkind = 'r' AND c.relrowsecurity AND c.relname NOT IN ('tenants', 'device_credentials', 'pairing_challenges', 'mcp_bindings', 'mcp_issuer_operators', 'mcp_binding_grants', 'slack_installations', 'permission_policy_epochs', 'permission_revoke_epochs', 'telegram_links')
             AND (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) <> 1),
          0, 'every standard RLS table has exactly one policy');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename NOT IN ('tenants', 'device_credentials', 'pairing_challenges', 'mcp_bindings', 'mcp_issuer_operators', 'mcp_binding_grants', 'slack_installations', 'permission_policy_epochs', 'permission_revoke_epochs', 'telegram_links')
             AND (policyname <> 'tenant_rls' OR cmd <> 'ALL' OR roles <> ARRAY['public']::name[])),
          0, 'every standard policy is tenant_rls FOR ALL TO PUBLIC');

-- Every policy compares against current_tenant_id().
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename NOT IN ('tenants', 'device_credentials', 'pairing_challenges', 'mcp_bindings', 'mcp_issuer_operators', 'mcp_binding_grants', 'slack_installations', 'permission_policy_epochs', 'permission_revoke_epochs', 'telegram_links')
             AND (qual IS NULL OR qual NOT LIKE '%current_tenant_id()%')),
          0, 'every standard policy has a USING expression keyed on current_tenant_id()');

-- An explicit WITH CHECK exists only where it was written on purpose, and it is
-- keyed on the tenant as well (elsewhere WITH CHECK defaults to USING).
SELECT is((SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_policies
            WHERE schemaname = 'public' AND tablename NOT IN ('tenants', 'device_credentials', 'pairing_challenges', 'mcp_bindings', 'mcp_issuer_operators', 'mcp_binding_grants', 'slack_installations', 'permission_policy_epochs', 'permission_revoke_epochs', 'telegram_links') AND with_check IS NOT NULL),
          ARRAY['google_purchase_aliases', 'phone_installations', 'push_sessions'],
          'only the three documented standard tables carry an explicit WITH CHECK');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename NOT IN ('tenants', 'device_credentials', 'pairing_challenges', 'mcp_bindings', 'mcp_issuer_operators', 'mcp_binding_grants', 'slack_installations', 'permission_policy_epochs', 'permission_revoke_epochs', 'telegram_links')
             AND with_check IS NOT NULL AND with_check NOT LIKE '%current_tenant_id()%'),
          0, 'an explicit WITH CHECK is keyed on current_tenant_id()');

SELECT is((SELECT array_agg(policyname::text || ':' || cmd || ':' || roles::text || ':' ||
    coalesce(qual, '-') || ':' || coalesce(with_check, '-') ORDER BY policyname)
  FROM pg_policies WHERE schemaname = 'public' AND tablename = 'mcp_bindings'),
  ARRAY[
    $p$binding_issue:INSERT:{public}:-:((CURRENT_USER = 'aicos_mcp_issuer'::name) AND (SESSION_USER = CURRENT_USER) AND (tenant_id = current_tenant_id()))$p$,
    'binding_read:SELECT:{public}:(tenant_id = current_tenant_id()):-',
    $p$binding_replace:UPDATE:{public}:((CURRENT_USER = 'aicos_mcp_issuer'::name) AND (SESSION_USER = CURRENT_USER) AND (tenant_id = current_tenant_id())):-$p$
  ], 'MCP binding writes require an isolated issuer login and bound tenant');

-- ONY-14. Operators have no write policy at all (owner-designated only). The
-- grant ledger is append-only and written by the isolated issuer login.
SELECT is((SELECT array_agg(tablename::text || ':' || policyname::text || ':' || cmd || ':' || roles::text || ':' ||
    coalesce(qual, '-') || ':' || coalesce(with_check, '-') ORDER BY tablename, policyname)
  FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('mcp_issuer_operators', 'mcp_binding_grants')),
  ARRAY[
    'mcp_binding_grants:grant_read:SELECT:{public}:(tenant_id = current_tenant_id()):-',
    $p$mcp_binding_grants:grant_record:INSERT:{public}:-:((CURRENT_USER = 'aicos_mcp_issuer'::name) AND (SESSION_USER = CURRENT_USER) AND (tenant_id = current_tenant_id()))$p$,
    'mcp_issuer_operators:operator_read:SELECT:{public}:(tenant_id = current_tenant_id()):-'
  ], 'MCP operators are owner-designated and the grant ledger is issuer append-only');

-- BRA-053. Only signed webhook routing needs the additional SELECT
-- scope. Writes remain tenant-bound, including the implicit WITH CHECK.
SELECT is(
  (SELECT string_agg(policyname || ':' || cmd || ':' || permissive || ':' ||
            roles::text || ':' || coalesce(qual, '-') || ':' || coalesce(with_check, '-'), E'\n' ORDER BY policyname)
     FROM pg_policies WHERE schemaname = 'public' AND tablename = 'slack_installations'),
  $slack$slack_lookup:SELECT:PERMISSIVE:{public}:(current_setting('app.system_scope'::text, true) = 'on'::text):-
tenant_rls:ALL:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-$slack$,
  'Slack allows system routing reads and only tenant-scoped writes');

-- tenants (BRA-359): RLS on (not forced), open SELECT/INSERT/UPDATE, DELETE only for the bound tenant's own row.
SELECT is((SELECT (SELECT relrowsecurity::text || relforcerowsecurity::text FROM pg_class
                    WHERE oid = 'public.tenants'::regclass) || ';'
                  || string_agg(cmd || ':' || coalesce(qual, '-') || ':' || coalesce(with_check, '-'), ',' ORDER BY cmd)
             FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants'),
          'truefalse;DELETE:((current_tenant_id() IS NOT NULL) AND (id = current_tenant_id())):-,'
          || 'INSERT:-:true,SELECT:true:-,UPDATE:true:true',
          'tenants has RLS (not forced) with open SELECT/INSERT/UPDATE and an own-row-only DELETE');
-- Names and PERMISSIVE are pinned too (a RESTRICTIVE or renamed policy would change the meaning).
SELECT is((SELECT string_agg(cmd || '=' || policyname || ':' || permissive, ',' ORDER BY cmd)
             FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants'),
          'DELETE=tenants_delete:PERMISSIVE,INSERT=tenants_insert:PERMISSIVE,'
          || 'SELECT=tenants_select:PERMISSIVE,UPDATE=tenants_update:PERMISSIVE',
          'tenants policies are named tenants_<command> and all PERMISSIVE');

-- BRA-437. Pin every role, command, USING and WITH CHECK. A generic ALL
-- policy would allow the runtime role to mint or delete its own credentials.
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || permissive || ':' ||
            roles::text || ':' || coalesce(qual, '-') || ':' || coalesce(with_check, '-'), E'\n' ORDER BY policyname)
     FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('pairing_challenges', 'device_credentials')),
  $policies$pairing_challenges:challenge_issue:INSERT:PERMISSIVE:{public}:-:((tenant_id = current_tenant_id()) AND (consumed_at IS NULL))
pairing_challenges:challenge_read:SELECT:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-
pairing_challenges:challenge_use:UPDATE:PERMISSIVE:{public}:((tenant_id = current_tenant_id()) AND ((consumed_at IS NULL) OR ((CURRENT_USER = 'aicos_pairing'::name) AND (pg_trigger_depth() = 2)))):((tenant_id = current_tenant_id()) AND (consumed_at IS NOT NULL))
device_credentials:credential_change:UPDATE:PERMISSIVE:{public}:((tenant_id = current_tenant_id()) AND (revoked_at IS NULL)):(tenant_id = current_tenant_id())
device_credentials:credential_delegate:INSERT:PERMISSIVE:{public}:-:((CURRENT_USER = 'aicos_pairing'::name) AND (tenant_id = current_tenant_id()) AND (pg_trigger_depth() = 1) AND (delegation_id IS NOT NULL) AND (revoked_at IS NULL) AND (enrolled_at IS NULL))
device_credentials:credential_read:SELECT:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-$policies$,
  'pairing policies forbid self-provisioning and deletion and restrict state transitions');

-- BRA-408 Stop authority: both entry points run as definer with a pinned path
-- and nobody but explicitly granted roles may call them; the record is immutable.
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('commit_signed_paired_stop', 'read_paired_stop_link'))
   || E'\n' || (SELECT string_agg(pg_get_triggerdef(t.oid), E'\n' ORDER BY t.tgname) FROM pg_trigger t
      WHERE t.tgrelid = 'paired_audit.stops'::regclass AND NOT t.tgisinternal),
  E'commit_signed_paired_stop:true:search_path=pg_catalog:true\nread_paired_stop_link:true:search_path=pg_catalog:true\n'
  || E'CREATE TRIGGER immutable BEFORE DELETE OR UPDATE OR TRUNCATE ON paired_audit.stops FOR EACH STATEMENT EXECUTE FUNCTION paired_audit.immutable()\n'
  || 'CREATE TRIGGER project_stop AFTER INSERT ON paired_audit.stops FOR EACH ROW EXECUTE FUNCTION paired_audit.project_stop()',
  'Stop authority functions are pinned definers without PUBLIC execute and paired_audit.stops is immutable');

-- ONY-06 policy epoch: the runtime role may only read its tenant's row; the
-- epoch moves only through the pinned definers (owner, RLS not forced).
SELECT is(
  (SELECT string_agg(policyname || ':' || cmd || ':' || permissive || ':' || roles::text || ':' ||
            coalesce(qual, '-') || ':' || coalesce(with_check, '-'), E'\n' ORDER BY policyname)
     FROM pg_policies WHERE schemaname = 'public' AND tablename = 'permission_policy_epochs')
   || E'\n' || (SELECT relrowsecurity::text || relforcerowsecurity::text FROM pg_class
                 WHERE oid = 'public.permission_policy_epochs'::regclass),
  E'epoch_read:SELECT:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-\ntruefalse',
  'permission_policy_epochs is read-only for every non-owner role');
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('bump_permission_epoch', 'permission_policy_epoch'))
   || E'\n' || (SELECT string_agg(c.relname, ',' ORDER BY c.relname) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'permission_epoch' AND NOT t.tgisinternal
        AND t.tgfoid = 'public.bump_permission_epoch()'::regprocedure),
  E'bump_permission_epoch:true:search_path=pg_catalog:true\npermission_policy_epoch:true:search_path=pg_catalog:true\n'
  || 'agents,companies,company_members,mcp_binding_grants,mcp_bindings,mcp_preferences,users',
  'policy epoch definers are pinned without PUBLIC execute and bump on every authority input');

-- Schema batch 2026-12-21: the two definers are pinned, SECURITY DEFINER and
-- not executable by PUBLIC; every new trigger function is an invoker with a
-- pinned path; the effect consumption key is closed to every non-owner role.
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('lock_ordered_review_signer', 'consume_execution_grant', 'retain_ledger_row', 'guard_budget_alert_delivery',
                        'bump_external_config_version', 'guard_usage_report', 'guard_conversation', 'guard_conversation_call',
                        'guard_telegram_fact', 'guard_telegram_binding')),
  E'bump_external_config_version:true:search_path=pg_catalog:true\n'
  || E'consume_execution_grant:true:search_path=pg_catalog,join_collapse_limit=1,jit=off:true\n'
  || E'guard_budget_alert_delivery:false:search_path=pg_catalog:true\n'
  || E'guard_conversation:false:search_path=pg_catalog:true\n'
  || E'guard_conversation_call:false:search_path=pg_catalog:true\n'
  || E'guard_telegram_binding:false:search_path=pg_catalog:true\n'
  || E'guard_telegram_fact:false:search_path=pg_catalog:true\n'
  || E'guard_usage_report:false:search_path=pg_catalog:true\n'
  || E'lock_ordered_review_signer:true:search_path=pg_catalog:true\n'
  || 'retain_ledger_row:true:search_path=pg_catalog:true',
  'schema batch functions: definers pinned without PUBLIC execute, other triggers invoker with a pinned path');
SELECT is(
  (SELECT string_agg(c.relname || '.' || t.tgname || '>' || t.tgfoid::regproc::text, ',' ORDER BY c.relname, t.tgname)
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND c.relname IN ('budget_alert_deliveries', 'usage_reports', 'conversations', 'conversation_calls',
          'telegram_links', 'telegram_updates', 'telegram_job_consents', 'external_connections')),
  'budget_alert_deliveries.budget_alert_delivery_transition>guard_budget_alert_delivery,'
  || 'budget_alert_deliveries.retain_budget_alert_delivery>retain_ledger_row,'
  || 'conversation_calls.conversation_call_transition>guard_conversation_call,'
  || 'conversation_calls.retain_conversation_call>retain_ledger_row,'
  || 'conversations.conversation_transition>guard_conversation,'
  || 'conversations.retain_conversation>retain_ledger_row,'
  || 'external_connections.external_config_version>bump_external_config_version,'
  || 'telegram_job_consents.retain_telegram_consent>retain_ledger_row,'
  || 'telegram_job_consents.telegram_consent_binding>guard_telegram_binding,'
  || 'telegram_job_consents.telegram_consent_fact>guard_telegram_fact,'
  || 'telegram_links.retain_telegram_link>retain_ledger_row,'
  || 'telegram_links.telegram_link_binding>guard_telegram_binding,'
  || 'telegram_links.telegram_link_fact>guard_telegram_fact,'
  || 'telegram_updates.retain_telegram_update>retain_ledger_row,'
  || 'telegram_updates.telegram_update_binding>guard_telegram_binding,'
  || 'telegram_updates.telegram_update_fact>guard_telegram_fact,'
  || 'usage_reports.retain_usage_report>retain_ledger_row,'
  || 'usage_reports.spend_record_no_truncate>refuse_spend_change,'
  || 'usage_reports.usage_report_immutable>guard_usage_report',
  'schema batch tables carry their transition and retention triggers');
SELECT is(
  (SELECT string_agg(policyname || ':' || cmd || ':' || qual, E'\n') FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'execution_grant_consumptions')
   || E'\n' || (SELECT count(*)::text FROM pg_class WHERE relname IN ('budget_alert_deliveries', 'usage_reports', 'conversations',
       'conversation_calls', 'telegram_links', 'telegram_updates', 'telegram_job_consents', 'execution_grant_consumptions')
       AND relnamespace = 'public'::regnamespace AND relrowsecurity)
   || E'\n' || (SELECT indexdef FROM pg_indexes WHERE indexname = 'execution_assignments_live_computer'),
  E'tenant_rls:ALL:((tenant_id = current_tenant_id()) AND false)\n8\n'
  || 'CREATE INDEX execution_assignments_live_computer ON public.execution_assignments USING btree (tenant_id, computer_id) WHERE (NOT ended)',
  'schema batch: consumption key closed, every new table under RLS, live-computer index present');


-- Schema batch 2 2026-12-21: definers pinned without PUBLIC execute, guard
-- triggers invoker with a pinned path; Watch keys and grants admit only the
-- pairing executor; every new table under RLS.
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('attest_coding_completion', 'consume_coding_completion', 'guard_coding_completion', 'consume_watch_grant',
                        'guard_watch_credential', 'guard_watch_decision_grant', 'guard_watch_decision')),
  E'attest_coding_completion:true:search_path=pg_catalog:true\n'
  || E'consume_coding_completion:true:search_path=pg_catalog:true\n'
  || E'consume_watch_grant:true:search_path=pg_catalog:true\n'
  || E'guard_coding_completion:false:search_path=pg_catalog:true\n'
  || E'guard_watch_credential:false:search_path=pg_catalog:true\n'
  || E'guard_watch_decision:false:search_path=pg_catalog:true\n'
  || 'guard_watch_decision_grant:false:search_path=pg_catalog:true',
  'schema batch 2 functions: definers pinned without PUBLIC execute, guards invoker with a pinned path');
SELECT is(
  (SELECT string_agg(pg_get_triggerdef(t.oid), E'\n' ORDER BY t.tgname)
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND c.relname IN ('coding_completion_attestations', 'watch_credentials', 'watch_decision_grants', 'watch_decisions')),
  E'CREATE TRIGGER guard_coding_completion BEFORE INSERT OR DELETE OR UPDATE ON public.coding_completion_attestations FOR EACH ROW EXECUTE FUNCTION guard_coding_completion()\n'
  || E'CREATE TRIGGER guard_watch_credential BEFORE INSERT OR UPDATE ON public.watch_credentials FOR EACH ROW EXECUTE FUNCTION guard_watch_credential()\n'
  || E'CREATE TRIGGER guard_watch_decision BEFORE INSERT OR DELETE OR UPDATE ON public.watch_decisions FOR EACH ROW EXECUTE FUNCTION guard_watch_decision()\n'
  || 'CREATE TRIGGER guard_watch_decision_grant BEFORE INSERT OR UPDATE ON public.watch_decision_grants FOR EACH ROW EXECUTE FUNCTION guard_watch_decision_grant()',
  'schema batch 2 tables carry their guard triggers');
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || qual, E'\n' ORDER BY tablename) FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('coding_completion_attestations', 'watch_credentials', 'watch_decision_grants', 'watch_decisions'))
   || E'\n' || (SELECT count(*)::text FROM pg_class WHERE relname IN ('coding_completion_attestations', 'watch_credentials',
       'watch_decision_grants', 'watch_decisions') AND relnamespace = 'public'::regnamespace AND relrowsecurity),
  E'coding_completion_attestations:tenant_rls:ALL:(tenant_id = current_tenant_id())\n'
  || E'watch_credentials:tenant_rls:ALL:((CURRENT_USER = ''aicos_pairing''::name) AND (tenant_id = current_tenant_id()))\n'
  || E'watch_decision_grants:tenant_rls:ALL:((CURRENT_USER = ''aicos_pairing''::name) AND (tenant_id = current_tenant_id()))\n'
  || E'watch_decisions:tenant_rls:ALL:(tenant_id = current_tenant_id())\n4',
  'schema batch 2: Watch keys and grants are pairing-only, every new table under RLS');
-- Schema batch 3 2026-12-21 (ENT-03, MAL-01 r4): approval definers pinned without
-- PUBLIC execute, guard invoker with a pinned path, the table under RLS, and the
-- tenant-wide usage index present.
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('issue_skill_install_approval', 'consume_skill_install_approval', 'guard_skill_install_approval')),
  E'consume_skill_install_approval:true:search_path=pg_catalog:true\n'
  || E'guard_skill_install_approval:false:search_path=pg_catalog:true\n'
  || 'issue_skill_install_approval:true:search_path=pg_catalog:true',
  'schema batch 3 functions: definers pinned without PUBLIC execute, guard invoker with a pinned path');
SELECT is(
  (SELECT string_agg(pg_get_triggerdef(t.oid), E'\n' ORDER BY t.tgname)
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND c.relname = 'skill_install_approvals'),
  'CREATE TRIGGER guard_skill_install_approval BEFORE INSERT OR DELETE OR UPDATE ON public.skill_install_approvals FOR EACH ROW EXECUTE FUNCTION guard_skill_install_approval()',
  'schema batch 3: skill install approvals carry their guard trigger');
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || qual, E'\n') FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'skill_install_approvals')
   || E'\n' || (SELECT relrowsecurity::text FROM pg_class WHERE relname = 'skill_install_approvals' AND relnamespace = 'public'::regnamespace)
   || E'\n' || (SELECT indexdef FROM pg_indexes WHERE indexname = 'usage_reports_tenant_id_received_at_idx')
   || E'\n' || (SELECT (i.indisvalid AND i.indisready)::text FROM pg_index i WHERE i.indexrelid = 'public.usage_reports_tenant_id_received_at_idx'::regclass),
  E'skill_install_approvals:tenant_rls:ALL:(tenant_id = current_tenant_id())\ntrue\n'
  || E'CREATE INDEX usage_reports_tenant_id_received_at_idx ON public.usage_reports USING btree (tenant_id, received_at)\ntrue',
  'schema batch 3: approvals under the tenant policy, tenant-wide usage index present');
-- Schema batch 4 2026-12-22. ONY-06: the per-user counter is read-only and moved
-- by the scoped permission triggers alone. AJS-10: one extra SELECT scope for
-- the webhook, closed to the pairing executor; writes stay tenant-bound.
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || permissive || ':' || roles::text || ':' ||
            coalesce(qual, '-') || ':' || coalesce(with_check, '-'), E'\n' ORDER BY tablename, policyname)
     FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('permission_revoke_epochs', 'telegram_links', 'tenant_egress_rules'))
   || E'\n' || (SELECT count(*)::text FROM pg_class WHERE relname IN ('permission_revoke_epochs', 'telegram_links', 'tenant_egress_rules')
       AND relnamespace = 'public'::regnamespace AND relrowsecurity),
  $p$permission_revoke_epochs:epoch_read:SELECT:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-
telegram_links:telegram_lookup:SELECT:PERMISSIVE:{public}:((CURRENT_USER <> 'aicos_pairing'::name) AND (current_setting('app.system_scope'::text, true) = 'on'::text)):-
telegram_links:tenant_rls:ALL:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-
tenant_egress_rules:tenant_rls:ALL:PERMISSIVE:{public}:(tenant_id = current_tenant_id()):-
3$p$, 'schema batch 4: counter read-only, Telegram lookup SELECT only, egress rules tenant-bound');
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('apply_external_control_decision', 'bump_permission_revoke_epoch', 'claim_paired_delivery', 'commit_signed_paired_decision',
                        'end_paired_delivery', 'guard_paired_decision', 'guard_tenant_egress_rule', 'invalidate_paired_grant',
                        'permission_revoke_epoch', 'stamp_permission_revoke_epoch')),
  E'apply_external_control_decision:true:search_path=pg_catalog,join_collapse_limit=1,jit=off:true\n'
  || E'bump_permission_revoke_epoch:true:search_path=pg_catalog:true\n'
  || E'claim_paired_delivery:true:search_path=pg_catalog:true\n'
  || E'commit_signed_paired_decision:true:search_path=pg_catalog:true\n'
  || E'end_paired_delivery:true:search_path=pg_catalog:true\n'
  || E'guard_paired_decision:false:search_path=pg_catalog:true\n'
  || E'guard_tenant_egress_rule:false:search_path=pg_catalog:true\n'
  || E'invalidate_paired_grant:true:search_path=pg_catalog:true\n'
  || E'permission_revoke_epoch:true:search_path=pg_catalog:true\n'
  || 'stamp_permission_revoke_epoch:true:search_path=pg_catalog:true',
  'schema batch 4 functions: definers pinned without PUBLIC execute, guards invoker with a pinned path');
SELECT is(
  (SELECT string_agg(pg_get_triggerdef(t.oid), E'\n' ORDER BY t.tgname)
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND c.relname IN ('scoped_permissions', 'permission_revoke_epochs', 'tenant_egress_rules')),
  E'CREATE TRIGGER guard_tenant_egress_rule BEFORE INSERT OR UPDATE ON public.tenant_egress_rules FOR EACH ROW EXECUTE FUNCTION guard_tenant_egress_rule()\n'
  || E'CREATE TRIGGER permission_revoke_epoch AFTER UPDATE OF revoked_at ON public.scoped_permissions FOR EACH ROW WHEN (((old.revoked_at IS NULL) AND (new.revoked_at IS NOT NULL))) EXECUTE FUNCTION bump_permission_revoke_epoch()\n'
  || E'CREATE TRIGGER permission_revoke_stamp BEFORE INSERT OR UPDATE OF revoke_epoch ON public.scoped_permissions FOR EACH ROW EXECUTE FUNCTION stamp_permission_revoke_epoch()\n'
  || 'CREATE TRIGGER retain_tenant_egress_rule BEFORE DELETE ON public.tenant_egress_rules FOR EACH ROW EXECUTE FUNCTION retain_ledger_row()',
  'schema batch 4 tables carry their stamp, counter, guard and retention triggers');
SELECT is(
  (SELECT indexdef FROM pg_indexes WHERE indexname = 'tenant_egress_rules_live_key')
   || E'\n' || (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'paired_approvals_host_ended_check'),
  E'CREATE UNIQUE INDEX tenant_egress_rules_live_key ON public.tenant_egress_rules USING btree (tenant_id, purpose, origin, path_prefix) WHERE (revoked_at IS NULL)\n'
  || 'CHECK (((host_ended_at IS NULL) OR ((revoked_at IS NOT NULL) AND (host_ended_at = revoked_at)))) NOT VALID',
  'schema batch 4: one live egress rule per destination, host end only beside its revocation');
-- Schema batch 4, second part (OTO-09 b, MAL-01, ENT-06, EK2-02).
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || qual, E'\n' ORDER BY tablename) FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('webhook_credentials', 'spend_session_holds', 'tenant_connector_spend'))
   || E'\n' || (SELECT count(*)::text FROM pg_class WHERE relname IN ('webhook_credentials', 'spend_session_holds', 'tenant_connector_spend')
       AND relnamespace = 'public'::regnamespace AND relrowsecurity),
  E'spend_session_holds:tenant_rls:ALL:(tenant_id = current_tenant_id())\n'
  || E'tenant_connector_spend:tenant_rls:ALL:(tenant_id = current_tenant_id())\n'
  || E'webhook_credentials:tenant_rls:ALL:(tenant_id = current_tenant_id())\n3',
  'schema batch 4 b: every new table under the tenant policy');
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname)
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('guard_webhook_credential', 'guard_spend_session_hold', 'mirror_connector_spend', 'guard_connector_spend')),
  E'guard_connector_spend:false:search_path=pg_catalog:true\n'
  || E'guard_spend_session_hold:false:search_path=pg_catalog:true\n'
  || E'guard_webhook_credential:false:search_path=pg_catalog:true\n'
  || 'mirror_connector_spend:true:search_path=pg_catalog:true',
  'schema batch 4 b functions: the mirror is a pinned definer, guards invoker, none for PUBLIC');
SELECT is(
  (SELECT string_agg(c.relname || '.' || t.tgname || '>' || t.tgfoid::regproc::text, ',' ORDER BY c.relname, t.tgname)
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND (c.relname IN ('webhook_credentials', 'spend_session_holds', 'tenant_connector_spend')
      OR (c.relname = 'tenant_connectors' AND t.tgname LIKE 'mirror_%'))),
  'spend_session_holds.retain_spend_session_hold>retain_spend_state,'
  || 'spend_session_holds.spend_record_no_truncate>refuse_spend_change,'
  || 'spend_session_holds.spend_session_hold_transition>guard_spend_session_hold,'
  || 'tenant_connector_spend.guard_connector_spend>guard_connector_spend,'
  || 'tenant_connector_spend.retain_connector_spend>retain_ledger_row,'
  || 'tenant_connector_spend.spend_record_no_truncate>refuse_spend_change,'
  || 'tenant_connectors.mirror_connector_spend_insert>mirror_connector_spend,'
  || 'tenant_connectors.mirror_connector_spend_update>mirror_connector_spend,'
  || 'webhook_credentials.guard_webhook_credential>guard_webhook_credential,'
  || 'webhook_credentials.retain_webhook_credential>retain_ledger_row',
  'schema batch 4 b tables carry their guard, mirror and retention triggers');
SELECT is(
  (SELECT string_agg(x.indexdef || ' ' || (i.indisvalid AND i.indisready)::text, E'\n' ORDER BY x.indexname)
     FROM pg_indexes x JOIN pg_index i ON i.indexrelid = ('public.' || x.indexname)::regclass
    WHERE x.indexname IN ('usage_reports_tenant_call_prefix_idx', 'activity_log_usage_report_prefix_idx', 'activity_log_deploy_health_idx')),
  E'CREATE INDEX activity_log_deploy_health_idx ON public.activity_log USING btree (tenant_id, resource_id, created_at) WHERE (action = ANY (ARRAY[''deploy_health.merge_record''::text, ''deploy_health.record''::text])) true\n'
  || E'CREATE INDEX activity_log_usage_report_prefix_idx ON public.activity_log USING btree (tenant_id, resource_id text_pattern_ops) WHERE (action = ''usage.report.record''::text) true\n'
  || 'CREATE INDEX usage_reports_tenant_call_prefix_idx ON public.usage_reports USING btree (tenant_id, call_id text_pattern_ops) WHERE (call_id IS NOT NULL) true',
  'schema batch 4 b: the three lookup indexes are present and valid');
-- Schema batch 5.
SELECT is(
  (SELECT string_agg(tablename || ':' || policyname || ':' || cmd || ':' || qual, E'\n' ORDER BY tablename) FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('caller_model_grants', 'hosted_usage', 'run_cost_consents', 'run_model_costs', 'webhook_sender_grants'))
   || E'\n' || (SELECT count(*)::text FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity
      AND relname IN ('caller_model_grants', 'hosted_usage', 'run_cost_consents', 'run_model_costs', 'webhook_sender_grants')),
  E'caller_model_grants:tenant_rls:ALL:(tenant_id = current_tenant_id())\n'
  || E'hosted_usage:tenant_rls:ALL:(tenant_id = current_tenant_id())\n'
  || E'run_cost_consents:tenant_rls:ALL:(tenant_id = current_tenant_id())\n'
  || E'run_model_costs:tenant_rls:ALL:(rls_open() OR (tenant_id = current_tenant_id()))\n'
  || E'webhook_sender_grants:tenant_rls:ALL:(tenant_id = current_tenant_id())\n5',
  'schema batch 5: every new table under the tenant policy; only model costs also in the system scope');
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname COLLATE "C")
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('artifact_decision_audited', 'guard_artifact_draft', 'guard_artifact_review_insert', 'guard_assignment_target', 'guard_caller_model_grant', 'guard_executor_app', 'guard_external_workflow', 'guard_run_cost_consent', 'guard_run_member_payer', 'guard_run_model_cost', 'guard_run_target', 'guard_schedule_session', 'guard_spend_session_hold', 'guard_webhook_sender_grant', 'guard_work_session', 'link_work_session', 'lock_artifact_review', 'retain_spend_state')),
  E'artifact_decision_audited:true:search_path=pg_catalog:true\n'
  || E'guard_artifact_draft:false:search_path=pg_catalog:true\n'
  || E'guard_artifact_review_insert:false:search_path=pg_catalog:true\n'
  || E'guard_assignment_target:false:search_path=pg_catalog:true\n'
  || E'guard_caller_model_grant:false:search_path=pg_catalog:true\n'
  || E'guard_executor_app:false:search_path=pg_catalog:true\n'
  || E'guard_external_workflow:false:search_path=pg_catalog:true\n'
  || E'guard_run_cost_consent:false:search_path=pg_catalog:true\n'
  || E'guard_run_member_payer:false:search_path=pg_catalog:true\n'
  || E'guard_run_model_cost:false:search_path=pg_catalog:true\n'
  || E'guard_run_target:false:search_path=pg_catalog:true\n'
  || E'guard_schedule_session:false:search_path=pg_catalog:true\n'
  || E'guard_spend_session_hold:false:search_path=pg_catalog:true\n'
  || E'guard_webhook_sender_grant:false:search_path=pg_catalog:true\n'
  || E'guard_work_session:false:search_path=pg_catalog:true\n'
  || E'link_work_session:false:search_path=pg_catalog:true\n'
  || E'lock_artifact_review:true:search_path=pg_catalog:true\n'
  || E'retain_spend_state:false:search_path=pg_catalog:true',
  'schema batch 5 functions: two pinned definers, guards invoker, none for PUBLIC; the replaced ones are closed too');
SELECT is(
  (SELECT string_agg(c.relname || '.' || t.tgname || '>' || t.tgfoid::regproc::text, E'\n' ORDER BY c.relname COLLATE "C", t.tgname COLLATE "C")
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (c.relname IN ('artifact_drafts', 'caller_model_grants', 'hosted_usage', 'run_cost_consents', 'run_model_costs', 'webhook_sender_grants')
      OR t.tgname IN ('guard_artifact_review_insert', 'guard_schedule_session', 'guard_run_member_payer_insert', 'guard_run_member_payer_update', 'guard_run_target_insert', 'guard_run_target_update', 'guard_executor_app', 'guard_assignment_target'))),
  E'artifact_drafts.guard_artifact_draft>guard_artifact_draft\n'
  || E'artifact_reviews.guard_artifact_review_insert>guard_artifact_review_insert\n'
  || E'caller_model_grants.guard_caller_model_grant>guard_caller_model_grant\n'
  || E'caller_model_grants.retain_caller_model_grant>retain_ledger_row\n'
  || E'execution_assignments.guard_assignment_target>guard_assignment_target\n'
  || E'executor_credentials.guard_executor_app>guard_executor_app\n'
  || E'run_cost_consents.guard_run_cost_consent>guard_run_cost_consent\n'
  || E'run_cost_consents.retain_run_cost_consent>retain_ledger_row\n'
  || E'run_model_costs.guard_run_model_cost>guard_run_model_cost\n'
  || E'run_model_costs.retain_run_model_cost>retain_ledger_row\n'
  || E'run_model_costs.spend_record_no_truncate>refuse_spend_change\n'
  || E'runs.guard_run_member_payer_insert>guard_run_member_payer\n'
  || E'runs.guard_run_member_payer_update>guard_run_member_payer\n'
  || E'runs.guard_run_target_insert>guard_run_target\n'
  || E'runs.guard_run_target_update>guard_run_target\n'
  || E'webhook_sender_grants.guard_webhook_sender_grant>guard_webhook_sender_grant\n'
  || E'webhook_sender_grants.retain_webhook_sender_grant>retain_ledger_row\n'
  || E'work_sessions.guard_schedule_session>guard_schedule_session',
  'schema batch 5 tables carry their guard and retention triggers');
SELECT is(
  (SELECT string_agg(conname || ':' || convalidated::text, ',' ORDER BY conname COLLATE "C") FROM pg_constraint WHERE conname IN (
    'agents_reasoning_effort_check', 'bench_runs_rubric_hash_check', 'executor_credentials_app_check', 'executor_credentials_name_check',
    'external_runs_workflow_id_check', 'runs_member_payer_check', 'runs_owner_consent_check', 'spend_session_holds_code_user_check',
    'spend_session_holds_session_kind_check', 'watch_credentials_phone_signature_check', 'work_sessions_schedule_pipeline_id_fkey'))
   || E'\n' || (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'spend_session_holds_session_kind_check'),
  'agents_reasoning_effort_check:true,bench_runs_rubric_hash_check:true,executor_credentials_app_check:true,executor_credentials_name_check:true,'
  || 'external_runs_workflow_id_check:true,runs_member_payer_check:true,runs_owner_consent_check:true,spend_session_holds_code_user_check:true,'
  || E'spend_session_holds_session_kind_check:true,watch_credentials_phone_signature_check:true,work_sessions_schedule_pipeline_id_fkey:true\n'
  || 'CHECK ((session_kind = ANY (ARRAY[''research''::text, ''compare''::text, ''cascade''::text, ''code''::text])))',
  'schema batch 5: every constraint added to an old table is validated and the session kinds are four');
SELECT is(
  (SELECT string_agg(x.indexdef || ' ' || (i.indisvalid AND i.indisready)::text, E'\n' ORDER BY x.indexname COLLATE "C") FROM pg_indexes x JOIN pg_index i ON i.indexrelid = ('public.' || x.indexname)::regclass
    WHERE x.indexname IN ('work_sessions_live_schedule', 'work_sessions_schedule_pipeline_id_idx')),
  E'CREATE UNIQUE INDEX work_sessions_live_schedule ON public.work_sessions USING btree (schedule_pipeline_id) WHERE ((schedule_pipeline_id IS NOT NULL) AND (NOT closed)) true\n'
  || 'CREATE INDEX work_sessions_schedule_pipeline_id_idx ON public.work_sessions USING btree (schedule_pipeline_id) WHERE (schedule_pipeline_id IS NOT NULL) true',
  'schema batch 5: one open session per schedule and an index for the cascade, both valid');
-- Schema batch 6.
SELECT is(
  (SELECT convalidated::text || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'execution_assignments_ended_reason_check'),
  'true:CHECK (((ended_reason IS NULL) OR (ended AND (ended_reason = ANY (ARRAY[''computer''::text, ''settled''::text, ''revoked''::text, ''lease''::text, ''run''::text, ''step''::text])))))',
  'schema batch 6: why an assignment ended, validated');
SELECT is(
  (SELECT x.indexdef || ' ' || (i.indisvalid AND i.indisready)::text FROM pg_indexes x JOIN pg_index i ON i.indexrelid = ('public.' || x.indexname)::regclass
    WHERE x.indexname = 'execution_effects_tenant_unsettled'),
  'CREATE INDEX execution_effects_tenant_unsettled ON public.execution_effects USING btree (tenant_id, dispatched_at) WHERE (settled_at IS NULL) true',
  'schema batch 6: the index of the unsettled effects is present and valid');
-- EK1-06: the lasting key of a phone.
SELECT is(
  (SELECT policyname || ':' || cmd || ':' || qual || ':' || with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'phone_installations')
   || ':' || (SELECT relrowsecurity::text FROM pg_class WHERE oid = 'public.phone_installations'::regclass),
  $p$tenant_rls:ALL:(tenant_id = current_tenant_id()):((tenant_id = current_tenant_id()) AND ((revoked_at IS NOT NULL) OR (CURRENT_USER = 'aicos_pairing'::name))):true$p$,
  'phone key: tenant policy, and only the pairing executor writes a live row');
SELECT is(
  (SELECT string_agg(p.proname || ':' || p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname COLLATE "C")
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('end_phone_installations', 'guard_phone_installation'))
   || E'\n' || (SELECT string_agg(t.tgname || '>' || t.tgfoid::regproc::text, ',' ORDER BY t.tgname COLLATE "C") FROM pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND (t.tgrelid = 'public.phone_installations'::regclass OR t.tgname = 'end_phone_installations')),
  E'end_phone_installations:true:search_path=pg_catalog:true\nguard_phone_installation:true:search_path=pg_catalog:true\n'
  || 'end_phone_installations>end_phone_installations,guard_phone_installation>guard_phone_installation,retain_phone_installation>retain_ledger_row',
  'phone key: guard, retention and the end with the paired phone; both pinned definers, none for PUBLIC');
SELECT is(
  (SELECT convalidated::text || ':' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'caller_model_grants_application_id_check')
   || E'\n' || (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'phone_installations_live'),
  E'true:CHECK ((application_id ~ ''^(device|executor|phone):[A-Za-z0-9_:-]{1,200}$''::text))\n'
  || 'CREATE UNIQUE INDEX phone_installations_live ON public.phone_installations USING btree (tenant_id, user_id, push_session) WHERE (revoked_at IS NULL)',
  'phone key: a third kind of installation for grants, and one live key per login');
-- MOB-12 with EK4-05: a Watch decision decides the paired approval.
SELECT is(
  (SELECT string_agg(p.oid::regprocedure::text || ':' || p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text, E'\n' ORDER BY p.proname COLLATE "C")
     FROM pg_proc p WHERE p.proname IN ('commit_watch_decision', 'signer_matches')),
  E'commit_watch_decision(text,text,text,text,text):true:search_path=pg_catalog:true\n'
  || 'paired_audit.signer_matches(paired_audit.decisions,text,text,text):false:search_path=pg_catalog:true',
  'Watch decision: one pinned definer and its signer check, none for PUBLIC');
SELECT is(
  (SELECT string_agg(conname || ':' || convalidated::text || ':' || pg_get_constraintdef(oid), E'\n' ORDER BY conname COLLATE "C") FROM pg_constraint
    WHERE conname = 'approvals_decided_channel_check' OR (conname = 'decisions_channel_check' AND conrelid = 'paired_audit.decisions'::regclass)),
  E'approvals_decided_channel_check:true:CHECK (((decided_channel IS NULL) OR (decided_channel = ANY (ARRAY[''desktop''::text, ''cli''::text, ''phone''::text, ''watch''::text]))))\n'
  || 'decisions_channel_check:true:CHECK ((channel = ANY (ARRAY[''phone''::text, ''watch''::text])))',
  'Watch decision: the channel is a known word on both sides, validated');
SELECT is(
  (SELECT column_default || ':' || is_nullable FROM information_schema.columns WHERE table_schema = 'paired_audit' AND table_name = 'decisions' AND column_name = 'channel'),
  '''phone''::text:NO', 'Watch decision: a decision without a named channel is the phone''s');
-- GUV-02: every change of a person's row passes the version that their stored permissions are pinned to.
SELECT is(
  (SELECT p.prosecdef::text || ':' || array_to_string(p.proconfig, ',') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text
            || E'\n' || t.tgenabled::text || ':' || pg_get_triggerdef(t.oid)
     FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = 'public.users'::regclass AND t.tgname = 'authority_version'),
  E'false:search_path=pg_catalog:true\n'
  || 'O:CREATE TRIGGER authority_version BEFORE INSERT OR UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION raise_authority_version()',
  'users.authority_version: raised by an enabled trigger on every row, pinned path, none for PUBLIC');
-- EKP-01: a table that wants the system scope asks rls_open(), so that the switch closes it too.
SELECT is(
  (SELECT string_agg(tablename || '.' || policyname, ',' ORDER BY tablename, policyname) FROM pg_policies WHERE schemaname = 'public'
    AND (qual ~ 'current_tenant_id\(\) IS NULL' OR with_check ~ 'current_tenant_id\(\) IS NULL')),
  NULL, 'no policy opens without a tenant except through rls_open()');
-- Spend records are append-only (20261228010000): the triggers stand on the log and on the holds, and the function is pinned and closed.
SELECT is(
  (SELECT string_agg(c.relname || '.' || t.tgname || '>' || t.tgfoid::regproc::text, E'\n' ORDER BY c.relname COLLATE "C", t.tgname COLLATE "C")
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgenabled = 'O' AND c.relname IN ('activity_log', 'spend_holds') AND t.tgname LIKE 'spend\_record\_%'),
  E'activity_log.spend_record_no_truncate>refuse_spend_change\n'
  || E'activity_log.spend_record_no_update>refuse_spend_change\n'
  || E'activity_log.spend_record_retained>retain_ledger_row\n'
  || E'spend_holds.spend_record_no_truncate>refuse_spend_change',
  'spend records carry their append-only triggers');
SELECT is(
  (SELECT p.prosecdef::text || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' ||
            (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))::text
     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'refuse_spend_change'),
  'false:search_path=pg_catalog:true',
  'the refusal of a changed spend record is an invoker function with a pinned path, closed to PUBLIC');
SELECT throws_ok('TRUNCATE ' || t || ' CASCADE', '42501', 'spend records are append-only', t || ' cannot be emptied, nor through a table it hangs on')
  FROM unnest(ARRAY['activity_log', 'spend_holds', 'spend_session_holds', 'usage_reports', 'run_model_costs', 'tenant_connector_spend', 'tenants']) AS t;
SELECT * FROM finish();
ROLLBACK;
