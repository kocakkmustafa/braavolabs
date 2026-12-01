-- Two-tenant fixture (tenant A = 'rls-ta', tenant B = 'rls-tb'), inserted as the
-- owner inside the test transaction (the owner bypasses RLS). Every row id ends
-- in -a or -b so the isolation test can pair them. Nothing here persists.
--
-- Covers every policy SHAPE in the schema:
--   direct tenant_id ...... companies, users, usage_meters, user_ai_configs,
--                           activity_log, email_suppressions, company_members,
--                           external_connections, ab_tests, web_research_sessions
--   company_id → company .. agents, pipelines, memory_items
--   user_id → user ........ devices, notification_prefs
--   run chain (1-3 joins) . runs, run_steps, tool_calls, approvals, steering_messages
--   two-sided join ........ memory_edges (from_id AND to_id)
--   parent chains ......... external_runs, ab_test_variants, ab_test_metrics,
--                           web_research_sources

INSERT INTO tenants (id, name, slug, updated_at)
SELECT 'rls-t' || s, 'RLS ' || s, 'rls-' || s, now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO users (id, tenant_id, email, updated_at)
SELECT 'rls-u-' || s, 'rls-t' || s, 'rls-' || s || '@example.invalid', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO companies (id, tenant_id, name, slug, updated_at)
SELECT 'rls-co-' || s, 'rls-t' || s, 'Co ' || s, 'rls-co-' || s, now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO agents (id, company_id, name, role, system_prompt, updated_at)
SELECT 'rls-ag-' || s, 'rls-co-' || s, 'Agent ' || s, 'worker', 'x', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO pipelines (id, company_id, name, updated_at)
SELECT 'rls-pl-' || s, 'rls-co-' || s, 'Pipeline ' || s, now() FROM (VALUES ('a'), ('b')) v(s);

-- tenant_id on runs / approvals is left NULL on purpose: that is the production
-- shape, and the policies must isolate such rows through the pipeline → company
-- chain.
INSERT INTO runs (id, pipeline_id, updated_at)
SELECT 'rls-ru-' || s, 'rls-pl-' || s, now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO run_steps (id, run_id, step_index, name, reasoning)
SELECT 'rls-rs-' || s, 'rls-ru-' || s, 0, 'step', 'x' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO tool_calls (id, run_step_id, tool_name)
SELECT 'rls-tc-' || s, 'rls-rs-' || s, 'tool' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO approvals (id, run_id, description)
SELECT 'rls-ap-' || s, 'rls-ru-' || s, 'approve me' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO steering_messages (id, run_id, kind, content)
SELECT 'rls-sm-' || s, 'rls-ru-' || s, 'INPUT', 'x' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO memory_items (id, company_id, type, content, updated_at)
SELECT 'rls-mi-' || s || n, 'rls-co-' || s, 'SEMANTIC', 'x', now()
FROM (VALUES ('a'), ('b')) v(s), (VALUES ('1'), ('2')) w(n);

INSERT INTO memory_edges (id, from_id, to_id, relation)
SELECT 'rls-me-' || s, 'rls-mi-' || s || '1', 'rls-mi-' || s || '2', 'relates' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO usage_meters (id, tenant_id, metric, period_start, period_end, updated_at)
SELECT 'rls-um-' || s, 'rls-t' || s, 'runs', now(), now() + interval '1 day', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO user_ai_configs (id, tenant_id, updated_at)
SELECT 'rls-uc-' || s, 'rls-t' || s, now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO activity_log (id, tenant_id, actor, action, resource)
SELECT 'rls-al-' || s, 'rls-t' || s, 'u', 'a', 'r' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO email_suppressions (id, tenant_id, email)
SELECT 'rls-es-' || s, 'rls-t' || s, 'x-' || s || '@example.invalid' FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO company_members (id, tenant_id, company_id, user_id)
SELECT 'rls-cm-' || s, 'rls-t' || s, 'rls-co-' || s, 'rls-u-' || s FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO devices (id, user_id, push_token, platform, updated_at)
SELECT 'rls-dv-' || s, 'rls-u-' || s, 'tok-' || s, 'ios', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO notification_prefs (id, user_id, updated_at)
SELECT 'rls-np-' || s, 'rls-u-' || s, now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO external_connections (id, tenant_id, platform, label, base_url, encrypted_credentials, updated_at)
SELECT 'rls-ec-' || s, 'rls-t' || s, 'GENERIC', 'c', 'https://example.invalid', 'x', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO external_runs (id, connection_id, external_id, status, updated_at)
SELECT 'rls-er-' || s, 'rls-ec-' || s, 'e-' || s, 'ok', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO ab_tests (id, tenant_id, company_id, agent_id, name, updated_at)
SELECT 'rls-ab-' || s, 'rls-t' || s, 'rls-co-' || s, 'rls-ag-' || s, 'test', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO ab_test_variants (id, test_id, name, config)
SELECT 'rls-av-' || s, 'rls-ab-' || s, 'v', '{}'::jsonb FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO ab_test_metrics (id, variant_id, metric, value)
SELECT 'rls-am-' || s, 'rls-av-' || s, 'm', 1 FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO web_research_sessions (id, tenant_id, company_id, query, updated_at)
SELECT 'rls-wr-' || s, 'rls-t' || s, 'rls-co-' || s, 'q', now() FROM (VALUES ('a'), ('b')) v(s);

INSERT INTO web_research_sources (id, session_id, url, content_hash)
SELECT 'rls-ws-' || s, 'rls-wr-' || s, 'https://example.invalid/' || s, 'h' FROM (VALUES ('a'), ('b')) v(s);

-- (table, tenant-A row id, tenant-B row id) for the table-driven assertions.
CREATE TEMP TABLE rls_probe (tbl text PRIMARY KEY, a_id text NOT NULL, b_id text NOT NULL);
INSERT INTO rls_probe (tbl, a_id, b_id) VALUES
  ('companies', 'rls-co-a', 'rls-co-b'), ('users', 'rls-u-a', 'rls-u-b'),
  ('usage_meters', 'rls-um-a', 'rls-um-b'), ('user_ai_configs', 'rls-uc-a', 'rls-uc-b'),
  ('activity_log', 'rls-al-a', 'rls-al-b'), ('email_suppressions', 'rls-es-a', 'rls-es-b'),
  ('company_members', 'rls-cm-a', 'rls-cm-b'), ('external_connections', 'rls-ec-a', 'rls-ec-b'),
  ('ab_tests', 'rls-ab-a', 'rls-ab-b'), ('web_research_sessions', 'rls-wr-a', 'rls-wr-b'),
  ('agents', 'rls-ag-a', 'rls-ag-b'), ('pipelines', 'rls-pl-a', 'rls-pl-b'),
  ('memory_items', 'rls-mi-a1', 'rls-mi-b1'), ('devices', 'rls-dv-a', 'rls-dv-b'),
  ('notification_prefs', 'rls-np-a', 'rls-np-b'), ('runs', 'rls-ru-a', 'rls-ru-b'),
  ('run_steps', 'rls-rs-a', 'rls-rs-b'), ('tool_calls', 'rls-tc-a', 'rls-tc-b'),
  ('approvals', 'rls-ap-a', 'rls-ap-b'), ('steering_messages', 'rls-sm-a', 'rls-sm-b'),
  ('memory_edges', 'rls-me-a', 'rls-me-b'), ('external_runs', 'rls-er-a', 'rls-er-b'),
  ('ab_test_variants', 'rls-av-a', 'rls-av-b'), ('ab_test_metrics', 'rls-am-a', 'rls-am-b'),
  ('web_research_sources', 'rls-ws-a', 'rls-ws-b');

-- An edge whose two ends belong to different tenants (from_id in A, to_id in B):
-- the memory_edges policy requires BOTH ends to be the caller's, so neither
-- tenant may see it.
INSERT INTO memory_edges (id, from_id, to_id, relation) VALUES ('rls-me-x', 'rls-mi-a1', 'rls-mi-b1', 'crosses');
