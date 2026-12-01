-- Migration: rls_force
--
-- FORCE ROW LEVEL SECURITY on every table with the tenant policy, so a
-- non-superuser table OWNER is filtered by the policies like any other role.
--
-- Kept separate from rls_phase2_fail_closed_switch on purpose. That migration
-- changes nothing while its switch is off. This one does not have that property:
--   * if the runtime connection is a superuser (or BYPASSRLS), FORCE has no
--     effect, because superusers always bypass RLS;
--   * if the runtime connection is a NON-superuser that OWNS the tables, it
--     bypassed RLS until now; from the moment this runs, a query of it that has a
--     tenant bound is narrowed to that tenant, switch or not. That is the intended end state, but it must be a deliberate step:
--     check `select rolsuper, rolbypassrls from pg_roles where rolname =
--     current_user` for the runtime connection first (packages/db/docs/rls-phase2.md).
-- A role that does not own the tables (e.g. `aicos_app`) was always filtered.
--
-- What FORCE does NOT do: a table owner with no tenant bound is still admitted
-- while the fail-closed switch is off (`rls_open()`), exactly like any other role.
-- Backups: `pg_dump` runs with row_security off, and for a FORCEd table that makes
-- a non-superuser owner fail with an error instead of dumping everything. Take
-- backups with a superuser or a BYPASSRLS role (check before this runs; BRA-007).
--
-- Locking: ALTER TABLE ... FORCE takes ACCESS EXCLUSIVE on each table inside this
-- one transaction. `lock_timeout` makes it fail fast; run in a low-traffic window.

-- Rollback: `ALTER TABLE <t> NO FORCE ROW LEVEL SECURITY;` for the same tables
-- (packages/db/docs/rls-phase2-rollback.sql, section 1). No data is touched.

SET lock_timeout = '10s';

ALTER TABLE ab_test_metrics FORCE ROW LEVEL SECURITY;
ALTER TABLE ab_test_variants FORCE ROW LEVEL SECURITY;
ALTER TABLE ab_tests FORCE ROW LEVEL SECURITY;
ALTER TABLE activity_log FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER TABLE company_members FORCE ROW LEVEL SECURITY;
ALTER TABLE contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE deals FORCE ROW LEVEL SECURITY;
ALTER TABLE devices FORCE ROW LEVEL SECURITY;
ALTER TABLE drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE email_suppressions FORCE ROW LEVEL SECURITY;
ALTER TABLE entitlement_events FORCE ROW LEVEL SECURITY;
ALTER TABLE eval_results FORCE ROW LEVEL SECURITY;
ALTER TABLE external_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE external_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE google_purchase_aliases FORCE ROW LEVEL SECURITY;
ALTER TABLE handoff_ledger FORCE ROW LEVEL SECURITY;
ALTER TABLE integrations FORCE ROW LEVEL SECURITY;
ALTER TABLE job_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE job_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE media_assets FORCE ROW LEVEL SECURITY;
ALTER TABLE media_generations FORCE ROW LEVEL SECURITY;
ALTER TABLE media_provider_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_edges FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_embeddings FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_items FORCE ROW LEVEL SECURITY;
ALTER TABLE mobile_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE notification_prefs FORCE ROW LEVEL SECURITY;
ALTER TABLE oidc_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE outreach_enrollments FORCE ROW LEVEL SECURITY;
ALTER TABLE outreach_sequences FORCE ROW LEVEL SECURITY;
ALTER TABLE pipeline_licenses FORCE ROW LEVEL SECURITY;
ALTER TABLE pipelines FORCE ROW LEVEL SECURITY;
ALTER TABLE push_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE run_steps FORCE ROW LEVEL SECURITY;
ALTER TABLE runs FORCE ROW LEVEL SECURITY;
ALTER TABLE steering_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE template_installs FORCE ROW LEVEL SECURITY;
ALTER TABLE template_ratings FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_connectors FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_repositories FORCE ROW LEVEL SECURITY;
ALTER TABLE tool_calls FORCE ROW LEVEL SECURITY;
ALTER TABLE usage_meters FORCE ROW LEVEL SECURITY;
ALTER TABLE user_ai_configs FORCE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER TABLE voice_agents FORCE ROW LEVEL SECURITY;
ALTER TABLE voice_calls FORCE ROW LEVEL SECURITY;
ALTER TABLE web_research_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE web_research_sources FORCE ROW LEVEL SECURITY;

RESET lock_timeout;
