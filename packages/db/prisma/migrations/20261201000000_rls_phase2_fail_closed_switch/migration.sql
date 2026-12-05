-- Migration: rls_phase2_fail_closed_switch
--
-- Tenant policies, expand step. Forward-compatible: with the new switch OFF (the
-- default after this migration) every policy behaves exactly as before, so the
-- API version currently in production keeps working unchanged. Nothing here
-- deletes or rewrites data. FORCE ROW LEVEL SECURITY is a separate migration
-- (20261201000100_rls_force) because, unlike everything here, it can change what
-- a non-superuser table owner sees even while the switch is off.
--
-- What changes
--   1. `rls_open()` replaces the hard-wired `current_tenant_id() IS NULL` escape
--      hatch in every tenant policy. It is true when
--        a) the session declared system scope (`app.system_scope = 'on'`), OR
--        b) no tenant is bound AND the fail-closed switch is not on
--           (the behaviour of every earlier migration).
--   2. The fail-closed switch is the GUC `app.rls_fail_closed`. It is NOT set by
--      this migration. Turning it on is a separate, approved step:
--        ALTER DATABASE <db> SET app.rls_fail_closed = 'on';   -- new connections
--      and its rollback is `ALTER DATABASE <db> RESET app.rls_fail_closed;`
--      (existing pooled connections keep the old value until the pool is
--      recycled; restart the API after either command). Do not turn it on before
--      every system path declares `app.system_scope` and every client path
--      without a tenant context goes through the tenant layer
--      (packages/db/docs/rls-phase2.md).
--   3. `email_suppressions` (has tenant_id, was left without RLS in
--      20261121100000) gets the same policy.
--   4. Role `aicos_app` (NOLOGIN, NOSUPERUSER, NOBYPASSRLS) with DML grants.
--      The operator gives it LOGIN and a password out of band (secret).
--      If the role was already created by hand, it is kept as it is (attributes
--      untouched) but the GRANTs below still widen it to DML on every table in
--      `public`, and `ALTER DEFAULT PRIVILEGES` applies to objects created later
--      by the role that runs this migration only (add `FOR ROLE <owner>` for a
--      different owner).
--
-- Locking: every tenant policy is rewritten in this one migration (one
-- transaction), so each table's lock is held until the end. `lock_timeout` below
-- makes it fail fast instead of queueing behind a long query; run it in a
-- low-traffic window and re-run if it times out (nothing is half-applied).
--
-- Rollback: packages/db/docs/rls-phase2-rollback.sql restores the exact
-- previous policies and drops the helpers. The data is untouched either way.


SET lock_timeout = '10s';

-- ── Helpers ───────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_system_scope() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT COALESCE(current_setting('app.system_scope', true), '') = 'on';
$$;

CREATE OR REPLACE FUNCTION rls_fail_closed() RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT lower(COALESCE(current_setting('app.rls_fail_closed', true), '')) IN ('on', 'true', '1');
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
CREATE POLICY tenant_rls ON email_suppressions
  USING (rls_open() OR tenant_id = current_tenant_id());

-- ── Switchable policies on every existing tenant table ─────────────
-- Generated from pg_policies: each USING / WITH CHECK is the previous
-- expression with `current_tenant_id() IS NULL` replaced by `rls_open()`.

ALTER POLICY tenant_rls ON ab_test_metrics
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (ab_test_variants v JOIN ab_tests t ON ((t.id = v.test_id))) WHERE ((v.id = ab_test_metrics.variant_id) AND (t.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON ab_test_variants
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ab_tests t WHERE ((t.id = ab_test_variants.test_id) AND (t.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON ab_tests
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON activity_log
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON agent_versions
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (agents a JOIN companies c ON ((c.id = a.company_id))) WHERE ((a.id = agent_versions.agent_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON agents
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = agents.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON approvals
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = approvals.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON companies
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON company_members
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON contacts
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = contacts.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON deals
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = deals.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON devices
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = devices.user_id) AND (u.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON drafts
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = drafts.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON entitlement_events
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON eval_results
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = eval_results.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON external_connections
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON external_runs
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM external_connections ec WHERE ((ec.id = external_runs.connection_id) AND (ec.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON google_purchase_aliases
  USING ((rls_open() OR (tenant_id = current_tenant_id())))
  WITH CHECK ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON handoff_ledger
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON integrations
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = integrations.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON job_messages
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON job_receipts
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON media_assets
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON media_generations
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON media_provider_keys
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON memory_edges
  USING ((rls_open() OR ((EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_edges.from_id) AND (c.tenant_id = current_tenant_id())))) AND (EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_edges.to_id) AND (c.tenant_id = current_tenant_id())))))));

ALTER POLICY tenant_rls ON memory_embeddings
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_embeddings.memory_item_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON memory_items
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = memory_items.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON mobile_subscriptions
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON notification_prefs
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = notification_prefs.user_id) AND (u.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON oidc_connections
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON outreach_enrollments
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (outreach_sequences os JOIN companies c ON ((c.id = os.company_id))) WHERE ((os.id = outreach_enrollments.sequence_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON outreach_sequences
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = outreach_sequences.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON pipeline_licenses
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON pipelines
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = pipelines.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON push_sessions
  USING ((rls_open() OR (tenant_id = current_tenant_id())))
  WITH CHECK ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON run_steps
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = run_steps.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON runs
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (pipelines p JOIN companies c ON ((c.id = p.company_id))) WHERE ((p.id = runs.pipeline_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON steering_messages
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = steering_messages.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON template_installs
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON template_ratings
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON tenant_connectors
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON tenant_repositories
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON tool_calls
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM (((run_steps rs JOIN runs r ON ((r.id = rs.run_id))) JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((rs.id = tool_calls.run_step_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON usage_meters
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON user_ai_configs
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON users
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON voice_agents
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = voice_agents.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER POLICY tenant_rls ON voice_calls
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON web_research_sessions
  USING ((rls_open() OR (tenant_id = current_tenant_id())));

ALTER POLICY tenant_rls ON web_research_sources
  USING ((rls_open() OR (EXISTS ( SELECT 1 FROM web_research_sessions s WHERE ((s.id = web_research_sources.session_id) AND (s.tenant_id = current_tenant_id()))))));

RESET lock_timeout;
