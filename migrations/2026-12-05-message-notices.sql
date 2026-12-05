-- "Message sent" notifications for every approved device.
-- Apply once to the SMS_DB (D1) database BEFORE enabling the new app version:
--   npx wrangler d1 execute sms-monitor --remote --file=migrations/2026-12-05-message-notices.sql
-- The Worker keeps sending SMS even if this table does not exist yet; it only skips notifications.
CREATE TABLE IF NOT EXISTS message_notices (
  message_id  TEXT PRIMARY KEY,          -- WhatsApp message id (one notice per WhatsApp message)
  sender      TEXT NOT NULL,             -- WhatsApp author phone number (972...)
  sender_name TEXT NOT NULL DEFAULT '',  -- display name of the author, '' when unknown
  text        TEXT NOT NULL,             -- the SMS text that was sent
  created_at  INTEGER NOT NULL,
  notified_at INTEGER                    -- set atomically by the first MODEM_ACCEPTED; NULL = not yet pushed
);
CREATE INDEX IF NOT EXISTS message_notices_created ON message_notices(created_at);
