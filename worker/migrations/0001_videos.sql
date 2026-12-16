-- Same shape as the SQLite `videos` table in ../db.py, plus columns for the R2 copy.
CREATE TABLE IF NOT EXISTS videos (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id  INTEGER,
    chat_id           INTEGER NOT NULL,
    source_url        TEXT NOT NULL,
    normalized_url    TEXT,
    platform          TEXT,
    title             TEXT,
    uploader          TEXT,
    duration_seconds  INTEGER,
    filesize_bytes    INTEGER,
    resolution        TEXT,
    upload_date       TEXT,
    telegram_file_id  TEXT,
    r2_key            TEXT,
    content_type      TEXT,
    media_index       INTEGER NOT NULL DEFAULT 0,
    status            TEXT NOT NULL,
    error_message     TEXT,
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_user ON videos(telegram_user_id);
CREATE INDEX IF NOT EXISTS idx_videos_platform ON videos(platform);
CREATE INDEX IF NOT EXISTS idx_videos_normalized ON videos(normalized_url, status);
