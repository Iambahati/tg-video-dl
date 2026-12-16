-- Failed links the bot can run again (Retry button, /failed), links being downloaded right now
-- (so the same link sent twice at once is downloaded once), small bits of bot state (storage
-- warning sent), and what kind of Telegram file each saved copy is (for inline sharing).
CREATE TABLE IF NOT EXISTS failures (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     INTEGER NOT NULL,
  source_url  TEXT NOT NULL,
  platform    TEXT,
  error       TEXT NOT NULL,
  job         TEXT NOT NULL,          -- the queue job as JSON, to run it again
  created_at  TEXT NOT NULL,
  retried_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_failures_chat ON failures(chat_id, id);

CREATE TABLE IF NOT EXISTS inflight (
  key         TEXT PRIMARY KEY,       -- link + settings
  owner       TEXT NOT NULL,          -- the job doing the download
  waiters     TEXT NOT NULL DEFAULT '[]', -- jobs for the same link that get the result too
  started_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS state (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

ALTER TABLE videos ADD COLUMN telegram_kind TEXT;
ALTER TABLE videos ADD COLUMN deleted_at TEXT;
CREATE INDEX IF NOT EXISTS idx_videos_status_created ON videos(status, created_at);
