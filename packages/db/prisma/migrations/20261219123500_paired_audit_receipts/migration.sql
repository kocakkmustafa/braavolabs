SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

-- Only new, atomic decision inserts get receipts. Never infer old events.
CREATE TABLE paired_audit.subjects (
  tenant_id text NOT NULL,
  kind text NOT NULL,
  subject text[] NOT NULL,
  ref uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  PRIMARY KEY (tenant_id, kind, subject)
);
CREATE TABLE paired_audit.receipts (
  receipt_id uuid PRIMARY KEY,
  company_id text NOT NULL,
  projection jsonb NOT NULL
);
REVOKE ALL ON paired_audit.subjects, paired_audit.receipts FROM PUBLIC;
CREATE TRIGGER freeze_subjects BEFORE UPDATE OR DELETE OR TRUNCATE ON paired_audit.subjects
  FOR EACH STATEMENT EXECUTE FUNCTION paired_audit.immutable();
CREATE TRIGGER freeze_receipts BEFORE UPDATE OR DELETE OR TRUNCATE ON paired_audit.receipts
  FOR EACH STATEMENT EXECUTE FUNCTION paired_audit.immutable();

CREATE FUNCTION paired_audit.alias_for(t text, k text, VARIADIC parts text[])
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO paired_audit.subjects(tenant_id,kind,subject) VALUES (t,k,parts)
    ON CONFLICT DO NOTHING;
  RETURN (SELECT replace(ref::text,'-','') FROM paired_audit.subjects
    WHERE tenant_id=t AND kind=k AND subject=parts);
END;
$$;

CREATE FUNCTION paired_audit.project() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  t text := NEW.tenant_id;
  company text;
BEGIN
  SELECT company_id INTO STRICT company FROM public.paired_approvals
    WHERE approval_id=NEW.approval_id AND tenant_id=t AND recipient_user_id=NEW.actor_id AND run_id=NEW.run_id;
  INSERT INTO paired_audit.receipts VALUES (NEW.receipt_id, company, jsonb_build_object(
    'protocol','braavo.decision-audit','version',1,
    'receiptRef',replace(NEW.receipt_id::text,'-',''),
    'actorRef',paired_audit.alias_for(t,'actor',NEW.actor_id),
    'deviceRef',paired_audit.alias_for(t,'device',NEW.device_id,NEW.key_id,NEW.public_key),
    'sessionRef',paired_audit.alias_for(t,'session',NEW.owner_session_id),
    'phoneSessionRef',paired_audit.alias_for(t,'session',NEW.phone_session_id),
    'decision',NEW.decision,'decidedAtMs',(extract(epoch FROM NEW.decided_at)*1000)::bigint,
    'scope',jsonb_build_object(
      'tenantRef',paired_audit.alias_for(t,'tenant',t),
      'runRef',paired_audit.alias_for(t,'run',NEW.run_id),
      'approvalRef',paired_audit.alias_for(t,'approval',NEW.approval_id),
      'actionRef',paired_audit.alias_for(t,'action',NEW.run_id,NEW.relay_session_id,
        NEW.local_task_id,NEW.local_action_id,NEW.action_hash))));
  RETURN NEW;
END;
$$;
CREATE TRIGGER project_decision AFTER INSERT ON paired_audit.decisions
  FOR EACH ROW EXECUTE FUNCTION paired_audit.project();

-- Caller is the dedicated executor, never a client or general application role.
CREATE FUNCTION public.read_paired_receipt(tenant text, target text, actor text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.projection FROM paired_audit.decisions d
    JOIN paired_audit.receipts r USING (receipt_id)
    JOIN public.users u ON u.tenant_id=d.tenant_id AND u.id=d.actor_id
    JOIN public.companies c ON c.tenant_id=d.tenant_id AND c.id=r.company_id
    JOIN public.company_members m ON m.tenant_id=d.tenant_id AND m.company_id=c.id AND m.user_id=u.id
  WHERE tenant=current_setting('app.tenant_id',true) AND d.tenant_id=tenant
    AND d.approval_id=target AND d.actor_id=actor AND c.status='ACTIVE'
    AND u.email_verified_at IS NOT NULL AND u.role IN ('ADMIN','OWNER')
$$;
REVOKE ALL ON FUNCTION public.read_paired_receipt(text,text,text) FROM PUBLIC;
COMMIT;
