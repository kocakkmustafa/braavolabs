SET lock_timeout = '3s';
SET statement_timeout = '30s';
ALTER TABLE notification_prefs ADD COLUMN IF NOT EXISTS suppress_when_desktop_active BOOLEAN NOT NULL DEFAULT FALSE;
