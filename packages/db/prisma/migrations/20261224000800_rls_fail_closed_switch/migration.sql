-- Schema batch 6 (EKP-01, row security phase 2): the switch that closes every tenant policy to a query without a tenant.
-- Off in every database until `app.rls_fail_closed` is set there; this migration does not set it.
--
-- Nothing changes while the switch is off, except that a bound tenant sees only its own email_suppressions. Every policy
-- keeps its own expression; only the escape `current_tenant_id() IS NULL` becomes `rls_open()`, which is the same as long
-- as the switch is off. With it on, a query without a tenant sees and writes nothing unless its transaction declared
-- `app.system_scope`. A bound tenant always wins: system scope never widens a query that has one.
--
-- The statements were written from the catalog of a database with every migration before this one; 00_catalog.test.sql
-- fails when a policy still opens without a tenant in any other way.
-- Locks: each statement is a transaction of its own and locks one table for a moment, so it cannot deadlock with live work
-- or hold it up for long. With the switch off an old and a new policy mean the same, so a stop halfway is harmless; every
-- statement can be run again (then `prisma migrate resolve --rolled-back` first).
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE OR REPLACE FUNCTION public.rls_fail_closed() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT lower(coalesce(current_setting('app.rls_fail_closed', true), '')) IN ('on', 'true', '1');
$$;

CREATE OR REPLACE FUNCTION public.rls_open() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.current_tenant_id() IS NULL
     AND (NOT public.rls_fail_closed() OR coalesce(current_setting('app.system_scope', true), '') = 'on');
$$;
COMMIT;

BEGIN;
ALTER POLICY tenant_rls ON ab_test_metrics USING (rls_open() OR (EXISTS ( SELECT 1
   FROM (ab_test_variants v
     JOIN ab_tests t ON ((t.id = v.test_id)))
  WHERE ((v.id = ab_test_metrics.variant_id) AND (t.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON ab_test_variants USING (rls_open() OR (EXISTS ( SELECT 1
   FROM ab_tests t
  WHERE ((t.id = ab_test_variants.test_id) AND (t.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON ab_tests USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON activity_log USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON agent_versions USING (rls_open() OR (EXISTS ( SELECT 1
   FROM (agents a
     JOIN companies c ON ((c.id = a.company_id)))
  WHERE ((a.id = agent_versions.agent_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON agents USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = agents.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON approvals USING (((CURRENT_USER <> 'aicos_pairing'::name) AND rls_open()) OR (EXISTS ( SELECT
   FROM ((runs r
     JOIN pipelines p ON ((p.id = r.pipeline_id)))
     JOIN companies c ON ((c.id = p.company_id)))
  WHERE ((r.id = approvals.run_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON companies USING (((CURRENT_USER <> 'aicos_pairing'::name) AND rls_open()) OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON company_members USING (((CURRENT_USER <> 'aicos_pairing'::name) AND rls_open()) OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON contacts USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = contacts.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON deals USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = deals.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON devices USING (rls_open() OR (EXISTS ( SELECT 1
   FROM users u
  WHERE ((u.id = devices.user_id) AND (u.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON drafts USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = drafts.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON entitlement_events USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON eval_results USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = eval_results.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON external_connections USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON external_runs USING (rls_open() OR (EXISTS ( SELECT 1
   FROM external_connections ec
  WHERE ((ec.id = external_runs.connection_id) AND (ec.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON google_purchase_aliases USING (rls_open() OR (tenant_id = current_tenant_id())) WITH CHECK (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON handoff_ledger USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON integrations USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = integrations.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON job_messages USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON job_receipts USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON media_assets USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON media_generations USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON media_provider_keys USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON memory_edges USING (rls_open() OR ((EXISTS ( SELECT 1
   FROM (memory_items mi
     JOIN companies c ON ((c.id = mi.company_id)))
  WHERE ((mi.id = memory_edges.from_id) AND (c.tenant_id = current_tenant_id())))) AND (EXISTS ( SELECT 1
   FROM (memory_items mi
     JOIN companies c ON ((c.id = mi.company_id)))
  WHERE ((mi.id = memory_edges.to_id) AND (c.tenant_id = current_tenant_id()))))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON memory_embeddings USING (rls_open() OR (EXISTS ( SELECT 1
   FROM (memory_items mi
     JOIN companies c ON ((c.id = mi.company_id)))
  WHERE ((mi.id = memory_embeddings.memory_item_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON memory_items USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = memory_items.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON mobile_subscriptions USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON notification_prefs USING (rls_open() OR (EXISTS ( SELECT 1
   FROM users u
  WHERE ((u.id = notification_prefs.user_id) AND (u.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON oidc_connections USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON outreach_enrollments USING (rls_open() OR (EXISTS ( SELECT 1
   FROM (outreach_sequences os
     JOIN companies c ON ((c.id = os.company_id)))
  WHERE ((os.id = outreach_enrollments.sequence_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON outreach_sequences USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = outreach_sequences.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON pipeline_licenses USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON pipelines USING (((CURRENT_USER <> 'aicos_pairing'::name) AND rls_open()) OR (EXISTS ( SELECT
   FROM companies c
  WHERE ((c.id = pipelines.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON push_sessions USING (rls_open() OR (tenant_id = current_tenant_id())) WITH CHECK (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON run_model_costs USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON run_steps USING (rls_open() OR (EXISTS ( SELECT 1
   FROM ((runs r
     JOIN pipelines p ON ((p.id = r.pipeline_id)))
     JOIN companies c ON ((c.id = p.company_id)))
  WHERE ((r.id = run_steps.run_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON runs USING (((CURRENT_USER <> 'aicos_pairing'::name) AND rls_open()) OR (EXISTS ( SELECT
   FROM (pipelines p
     JOIN companies c ON ((c.id = p.company_id)))
  WHERE ((p.id = runs.pipeline_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON schedule_attempts USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON schedule_policies USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON steering_messages USING (rls_open() OR (EXISTS ( SELECT 1
   FROM ((runs r
     JOIN pipelines p ON ((p.id = r.pipeline_id)))
     JOIN companies c ON ((c.id = p.company_id)))
  WHERE ((r.id = steering_messages.run_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON template_installs USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON template_ratings USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON tenant_connectors USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON tenant_repositories USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON tool_calls USING (rls_open() OR (EXISTS ( SELECT 1
   FROM (((run_steps rs
     JOIN runs r ON ((r.id = rs.run_id)))
     JOIN pipelines p ON ((p.id = r.pipeline_id)))
     JOIN companies c ON ((c.id = p.company_id)))
  WHERE ((rs.id = tool_calls.run_step_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON usage_meters USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON user_ai_configs USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON users USING ((tenant_id = current_tenant_id()) OR ((CURRENT_USER <> 'aicos_pairing'::name) AND rls_open()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON voice_agents USING (rls_open() OR (EXISTS ( SELECT 1
   FROM companies c
  WHERE ((c.id = voice_agents.company_id) AND (c.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON voice_calls USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON web_research_sessions USING (rls_open() OR (tenant_id = current_tenant_id()));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON web_research_sources USING (rls_open() OR (EXISTS ( SELECT 1
   FROM web_research_sessions s
  WHERE ((s.id = web_research_sources.session_id) AND (s.tenant_id = current_tenant_id())))));
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON work_session_runs USING ((tenant_id = current_tenant_id()) OR rls_open());
COMMIT;
BEGIN;
ALTER POLICY tenant_rls ON work_sessions USING ((tenant_id = current_tenant_id()) OR rls_open());
COMMIT;

-- It has a tenant but was left without a policy.
BEGIN;
ALTER TABLE email_suppressions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_rls ON email_suppressions;
CREATE POLICY tenant_rls ON email_suppressions USING (rls_open() OR tenant_id = current_tenant_id());
COMMIT;
