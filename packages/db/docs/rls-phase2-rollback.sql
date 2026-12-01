-- BRA-112 · rollback of 20261201000000_rls_phase2_fail_closed_switch.
-- Restores the exact previous policies (generated from the migration with
-- `rls_open()` -> `current_tenant_id() IS NULL`), removes FORCE, takes
-- email_suppressions back out of RLS and drops the helper functions.
-- Data is never touched. Run in one transaction with the owner role:
--   psql "$MIGRATE_DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f rls-phase2-rollback.sql
-- If the only goal is to stop being fail-closed, do NOT run this file: the
-- one-line switch rollback is enough and keeps FORCE and the new policies:
--   ALTER DATABASE <db> RESET app.rls_fail_closed;   -- takes effect on new connections
-- Prisma will still list the migration as applied after this script; if the
-- migration must be re-run later, delete its row from _prisma_migrations by
-- hand first (an operator decision, not part of this file).

ALTER TABLE ab_test_metrics NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON ab_test_metrics
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM (ab_test_variants v JOIN ab_tests t ON ((t.id = v.test_id))) WHERE ((v.id = ab_test_metrics.variant_id) AND (t.tenant_id = current_tenant_id()))))));

ALTER TABLE ab_test_variants NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON ab_test_variants
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM ab_tests t WHERE ((t.id = ab_test_variants.test_id) AND (t.tenant_id = current_tenant_id()))))));

ALTER TABLE ab_tests NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON ab_tests
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE activity_log NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON activity_log
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE agent_versions NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON agent_versions
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM (agents a JOIN companies c ON ((c.id = a.company_id))) WHERE ((a.id = agent_versions.agent_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON agents
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = agents.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE approvals NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON approvals
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = approvals.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE companies NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON companies
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE company_members NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON company_members
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE contacts NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON contacts
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = contacts.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE deals NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON deals
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = deals.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE devices NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON devices
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = devices.user_id) AND (u.tenant_id = current_tenant_id()))))));

ALTER TABLE drafts NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON drafts
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = drafts.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE entitlement_events NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON entitlement_events
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE eval_results NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON eval_results
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = eval_results.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE external_connections NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON external_connections
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE external_runs NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON external_runs
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM external_connections ec WHERE ((ec.id = external_runs.connection_id) AND (ec.tenant_id = current_tenant_id()))))));

ALTER TABLE google_purchase_aliases NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON google_purchase_aliases
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())))
  WITH CHECK ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE handoff_ledger NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON handoff_ledger
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE integrations NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON integrations
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = integrations.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE job_messages NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON job_messages
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE job_receipts NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON job_receipts
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE media_assets NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON media_assets
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE media_generations NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON media_generations
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE media_provider_keys NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON media_provider_keys
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE memory_edges NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON memory_edges
  USING ((current_tenant_id() IS NULL OR ((EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_edges.from_id) AND (c.tenant_id = current_tenant_id())))) AND (EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_edges.to_id) AND (c.tenant_id = current_tenant_id())))))));

ALTER TABLE memory_embeddings NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON memory_embeddings
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM (memory_items mi JOIN companies c ON ((c.id = mi.company_id))) WHERE ((mi.id = memory_embeddings.memory_item_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE memory_items NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON memory_items
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = memory_items.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE mobile_subscriptions NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON mobile_subscriptions
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE notification_prefs NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON notification_prefs
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = notification_prefs.user_id) AND (u.tenant_id = current_tenant_id()))))));

ALTER TABLE oidc_connections NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON oidc_connections
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE outreach_enrollments NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON outreach_enrollments
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM (outreach_sequences os JOIN companies c ON ((c.id = os.company_id))) WHERE ((os.id = outreach_enrollments.sequence_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE outreach_sequences NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON outreach_sequences
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = outreach_sequences.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE pipeline_licenses NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON pipeline_licenses
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE pipelines NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON pipelines
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = pipelines.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE push_sessions NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON push_sessions
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())))
  WITH CHECK ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE run_steps NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON run_steps
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = run_steps.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE runs NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON runs
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM (pipelines p JOIN companies c ON ((c.id = p.company_id))) WHERE ((p.id = runs.pipeline_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE steering_messages NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON steering_messages
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM ((runs r JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((r.id = steering_messages.run_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE template_installs NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON template_installs
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE template_ratings NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON template_ratings
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE tenant_connectors NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON tenant_connectors
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE tenant_repositories NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON tenant_repositories
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE tool_calls NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON tool_calls
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM (((run_steps rs JOIN runs r ON ((r.id = rs.run_id))) JOIN pipelines p ON ((p.id = r.pipeline_id))) JOIN companies c ON ((c.id = p.company_id))) WHERE ((rs.id = tool_calls.run_step_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE usage_meters NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON usage_meters
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE user_ai_configs NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON user_ai_configs
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE users NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON users
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE voice_agents NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON voice_agents
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM companies c WHERE ((c.id = voice_agents.company_id) AND (c.tenant_id = current_tenant_id()))))));

ALTER TABLE voice_calls NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON voice_calls
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE web_research_sessions NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON web_research_sessions
  USING ((current_tenant_id() IS NULL OR (tenant_id = current_tenant_id())));

ALTER TABLE web_research_sources NO FORCE ROW LEVEL SECURITY;
ALTER POLICY tenant_rls ON web_research_sources
  USING ((current_tenant_id() IS NULL OR (EXISTS ( SELECT 1 FROM web_research_sessions s WHERE ((s.id = web_research_sources.session_id) AND (s.tenant_id = current_tenant_id()))))));


-- email_suppressions goes back to "no RLS" (its state before this migration).
DROP POLICY IF EXISTS tenant_rls ON email_suppressions;
ALTER TABLE email_suppressions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE email_suppressions DISABLE ROW LEVEL SECURITY;

-- The helpers are unreferenced now that every policy is back to the old text.
DROP FUNCTION IF EXISTS rls_open();
DROP FUNCTION IF EXISTS rls_fail_closed();
DROP FUNCTION IF EXISTS app_system_scope();

-- Role aicos_app and its grants are left in place on purpose (harmless, and the
-- operator may already point RUNTIME_DATABASE_URL at it).
