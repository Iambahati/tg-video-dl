-- Which yt-dlp machine downloaded each file, and the last known state of every machine
-- (checked every 5 minutes by the Worker's cron; see src/monitor.ts).
ALTER TABLE videos ADD COLUMN node TEXT;

CREATE TABLE IF NOT EXISTS nodes (
    name        TEXT PRIMARY KEY,
    url         TEXT NOT NULL,
    status      TEXT NOT NULL,          -- 'up' or 'down'
    detail      TEXT,                   -- versions when up, the reason when down
    fail_count  INTEGER NOT NULL DEFAULT 0,
    last_ok_at  TEXT,
    changed_at  TEXT NOT NULL,          -- when status last flipped
    checked_at  TEXT NOT NULL
);
