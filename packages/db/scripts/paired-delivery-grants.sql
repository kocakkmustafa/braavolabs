-- Optional restricted extension after pairing-role-setup and migration.
-- No rights to decide, edit a grant or insert a recipient or queue item.
BEGIN;
GRANT EXECUTE ON FUNCTION public.consume_computer_click(text,text,text,text,uuid,uuid) TO aicos_pairing;
GRANT SELECT (id,tenant_id,status) ON companies TO aicos_pairing;
GRANT SELECT (id,tenant_id,company_id,user_id) ON company_members TO aicos_pairing;
GRANT SELECT (id,company_id) ON pipelines TO aicos_pairing;
GRANT SELECT (id,tenant_id,owner_user_id,workspace_id,pipeline_id,status,state,completed_at,deadline) ON runs TO aicos_pairing;
GRANT SELECT (id,tenant_id,run_id,action_hash,status,consumed_at,decided_at,decided_by,expires_at,created_at,nonce) ON approvals TO aicos_pairing;
GRANT INSERT (id,tenant_id,run_id,action_hash,expires_at,nonce,description,amount_usd,created_at) ON approvals TO aicos_pairing;
GRANT SELECT, UPDATE (claimed_at,revoked_at) ON paired_approvals TO aicos_pairing;
GRANT SELECT ON paired_outbox TO aicos_pairing;
GRANT EXECUTE ON FUNCTION lock_paired_grant(text,text,text) TO aicos_pairing;
GRANT EXECUTE ON FUNCTION commit_signed_paired_decision(text,text,text,text,text,text,text,text,text,text,text,bigint,text) TO aicos_pairing;
GRANT EXECUTE ON FUNCTION public.read_paired_receipt(text,text,text) TO aicos_pairing;
GRANT EXECUTE ON FUNCTION public.read_paired_link(text,text,text) TO aicos_pairing;
GRANT EXECUTE ON FUNCTION public.commit_signed_paired_stop(text,text,text,text,text,text,text,text,text,text,bigint) TO aicos_pairing;
GRANT EXECUTE ON FUNCTION public.read_paired_stop_link(text,uuid,text) TO aicos_pairing;
-- MOB-02: once-only consume of an executor-effect grant (schema batch 20261221000700).
GRANT EXECUTE ON FUNCTION public.consume_execution_grant(text,text,text,text,uuid,uuid) TO aicos_pairing;
-- MOB-12: once-only consume of a Watch decision grant (schema batch 2, 20261221100300).
-- The Watch table grants live in watch-decision-grants.sql (pairing-bootstrap's privilege allowlist).
GRANT EXECUTE ON FUNCTION public.consume_watch_grant(text,text,text,text,text) TO aicos_pairing;
-- AJS-08 b (20261222100200): retire a delivery whose relay host was seen to end.
GRANT EXECUTE ON FUNCTION public.end_paired_delivery(text,text,text) TO aicos_pairing;
-- OTO-02 (20261222100300): copy a signed phone verdict onto the agent's own n8n pause/resume request.
GRANT EXECUTE ON FUNCTION public.apply_external_control_decision(text,text,text,text) TO aicos_pairing;
COMMIT;
