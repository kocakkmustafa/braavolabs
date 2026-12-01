-- Migration: rls_phase2_fail_closed_switch  (BRA-112, M-14)
--
-- RLS Phase 2, expand step. Forward-compatible: with the new switch OFF (the
-- default after this migration) every policy behaves exactly as before, so the
-- API version currently in production keeps working unchanged. Nothing here
-- deletes or rewrites data.
--
-- What changes
--   1. `rls_open()` replaces the hard-wired `current_tenant_id() IS NULL` escape
--      hatch in every tenant policy. It is true when
--        a) the session declared system scope (`app.system_scope = 'on'`, set
--           per transaction by lib/db.ts for runWithoutTenant paths), OR
--        b) no tenant is bound AND the fail-closed switch is not on
--           (the legacy fail-open behaviour).
--   2. The fail-closed switch is the GUC `app.rls_fail_closed`. It is NOT set by
--      this migration. The live flip is a separate, approved step:
--        ALTER DATABASE <db> SET app.rls_fail_closed = 'on';   -- new connections
--      and its rollback is `ALTER DATABASE <db> RESET app.rls_fail_closed;`.
--      Do not flip before the API sets `app.system_scope` for every system path
--      (RLS_BIND_SYSTEM_SCOPE=true) and every client path without a tenant
--      context is routed through the tenant layer (packages/db/docs/rls-phase2.md).
--   3. FORCE ROW LEVEL SECURITY on every tenant table, so a non-superuser table
--      owner is subject to the policies too. Superusers still bypass RLS by
--      design; the runtime role must be `aicos_app` (below), never a superuser.
--   4. `email_suppressions` (has tenant_id, was left without RLS in
--      20261121100000) gets the same policy.
--   5. Role `aicos_app` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS) with DML grants.
--      The operator gives it LOGIN and a password out of band (secret).
--
-- Rollback: packages/db/docs/rls-phase2-rollback.sql restores the exact
-- previous policies and drops the helpers. The data is untouched either way.

-- ── Helpers ───────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_system_scope() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT COALESCE(current_setting('app.system_scope', true), '') = 'on';
$$;

CREATE OR REPLACE FUNCTION rls_fail_closed() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT COALESCE(current_setting('app.rls_fail_closed', true), '') = 'on';
$$;

CREATE OR REPLACE FUNCTION rls_open() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT app_system_scope() OR (current_tenant_id() IS NULL AND NOT rls_fail_closed());
$$;

-- ── Runtime role ──────────────────────────────────────────────────────────

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aicos_app') THEN
    BEGIN
      CREATE ROLE aicos_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'aicos_app not created: the migrating role lacks CREATEROLE; create it by hand (see packages/db/docs/rls-phase2.md)';
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aicos_app') THEN
    GRANT USAGE ON SCHEMA public TO aicos_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aicos_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aicos_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aicos_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aicos_app;
    IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
      REVOKE ALL ON TABLE _prisma_migrations FROM aicos_app;
    END IF;
  END IF;
END $$;

-- ── email_suppressions: RLS was intentionally deferred, now added ──────────

ALTER TABLE email_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_suppressions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON email_suppressions
  USING (rls_open() OR tenant_id = current_tenant_id());

-- ── FORCE + switchable policies on every existing tenant table ─────────────
-- Generated from pg_policies: each USING / WITH CHECK is the previous
-- expression with `current_tenant_id() IS NULL` replaced by `rls_open()`.

ALTER TABLE ab_test_metrics FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON ab_test_metrics
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (ab_test_variants v JOIN ab_tests t ON ((t.id = v.test_id))) WHERE ((v.id = ab_test_metrics.variant_id) AND (t.tenant_id = current_tenant_id()))))));

ALTER TABLE ab_test_variants FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON ab_test_variants
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ab_tests t WHERE ((t.id = ab_test_variants.test_id) AND (t.tenant_id = current_tenant_id()))))));

ALTER TABLE ab_tests FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON ab_tests
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE activity_log FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON activity_log
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE agent_versions FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON agent_versions
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (agents a JOIN companies c ON ((c.id = a.company_id))) WHERE ((a.id = agent_versions.agent_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON agents
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = agents.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE approvals FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON approvals
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = approvals.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON companies
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE company_members FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON company_members
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE contacts FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON contacts
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = contacts.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE deals FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON deals
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = deals.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE devices FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON devices
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = devices.user_id) AND (u.tenant_id = current_tenant_id()))))));

ALTER TABLE drafts FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON drafts
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = drafts.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE entitlement_events FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON entitlement_events
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE eval_results FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON eval_results
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = eval_results.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE external_connections FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON external_connections
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE external_runs FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON external_runs
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM external_connections ec WHERE ((ec.id = external_runs.connection_id) AND (ec.tenant_id = current_tenant_id()))))));

ALTER TABLE google_purchase_aliases FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON google_purchase_aliases
  USING ((rls_open() OR (tenant_id = current_tenant_id())))
  WITH CHECK ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE handoff_ledger FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON handoff_ledger
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE integrations FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON integrations
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = integrations.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE job_messages FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON job_messages
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE job_receipts FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON job_receipts
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE media_assets FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON media_assets
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE media_generations FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON media_generations
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE media_provider_keys FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON media_provider_keys
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE memory_edges FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON memory_edges
  USING ((rls_open() OR ((EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_edges.from_id) AND (c.tenant_id = current_tenant_id())))) AND (EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_edges.to_id) AND (c.tenant_id = current_tenant_id())))))));

ALTER TABLE memory_embeddings FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON memory_embeddings
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_embeddings.memory_item_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE memory_items FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON memory_items
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = memory_items.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE mobile_subscriptions FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON mobile_subscriptions
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE notification_prefs FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON notification_prefs
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = notification_prefs.user_id) AND (u.tenant_id = current_tenant_id()))))));

ALTER TABLE oidc_connections FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON oidc_connections
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE outreach_enrollments FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON outreach_enrollments
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (outreach_sequences os JOIN companies c ON ((c.id = os.company_id))) WHERE ((os.id = outreach_enrollments.sequence_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE outreach_sequences FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON outreach_sequences
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = outreach_sequences.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE pipeline_licenses FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON pipeline_licenses
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE pipelines FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON pipelines
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = pipelines.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE push_sessions FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON push_sessions
  USING ((rls_open() OR (tenant_id = current_tenant_id())))
  WITH CHECK ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE run_steps FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON run_steps
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = run_steps.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE runs FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON runs
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (pipelines p JOIN companies c ON ((c.id = p.company_id))) WHERE ((p.id = runs.pipeline_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE steering_messages FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON steering_messages
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = steering_messages.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE template_installs FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON template_installs
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE template_ratings FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON template_ratings
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE tenant_connectors FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON tenant_connectors
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE tenant_repositories FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON tenant_repositories
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE tool_calls FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON tool_calls
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (((run_steps rs JOIN runs r ON ((r.id = rs.run_id))) JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((rs.id = tool_calls.run_step_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE usage_meters FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON usage_meters
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE user_ai_configs FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON user_ai_configs
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON users
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE voice_agents FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON voice_agents
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = voice_agents.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE voice_calls FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON voice_calls
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE web_research_sessions FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON web_research_sessions
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER TABLE web_research_sources FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON web_research_sources
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM web_research_sessions s WHERE ((s.id = web_research_sources.session_id) AND (s.tenant_id = current_tenant_id()))))));

