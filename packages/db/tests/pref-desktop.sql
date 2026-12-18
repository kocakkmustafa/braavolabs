-- Run via psql on a disposable database. Replay the actual migration against
-- the old client shape, isolated from all application tables.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_temp, pg_catalog;
CREATE TEMP TABLE notification_prefs (
  id text PRIMARY KEY, approvals boolean DEFAULT true, risks boolean DEFAULT true,
  runs boolean DEFAULT false, drafts boolean DEFAULT false
);
INSERT INTO notification_prefs VALUES ('old',false,true,true,false);
\ir ../prisma/migrations/20261218163000_pref_desktop/migration.sql
INSERT INTO notification_prefs (id) VALUES ('new');
\ir ../prisma/migrations/20261218163000_pref_desktop/migration.sql
DO $$
BEGIN
  IF (SELECT count(*) FROM notification_prefs WHERE suppress_when_desktop_active IS FALSE) <> 2
    OR NOT EXISTS (SELECT FROM notification_prefs WHERE id = 'old' AND NOT approvals AND risks AND runs AND NOT drafts)
    THEN RAISE EXCEPTION 'Default or existing preferences changed'; END IF;
  UPDATE notification_prefs SET suppress_when_desktop_active = true WHERE id = 'old';
  UPDATE notification_prefs SET approvals = true WHERE id = 'old';
  IF NOT EXISTS (SELECT FROM notification_prefs WHERE id = 'old' AND approvals AND suppress_when_desktop_active)
    THEN RAISE EXCEPTION 'Legacy update lost opt-in'; END IF;
  BEGIN
    UPDATE notification_prefs SET suppress_when_desktop_active = NULL WHERE id = 'new';
    RAISE EXCEPTION 'Unexpected nullable preference';
  EXCEPTION WHEN not_null_violation THEN NULL;
  END;
END;
$$;
ROLLBACK;
