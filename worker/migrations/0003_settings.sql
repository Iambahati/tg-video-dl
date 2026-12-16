-- Download settings per chat (/settings in the bot; see src/prefs.ts), and which settings each
-- saved file was made with, so a link sent again with other settings is downloaded again.
CREATE TABLE IF NOT EXISTS settings (
  chat_id INTEGER PRIMARY KEY,
  prefs TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE videos ADD COLUMN variant TEXT;
