import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone

from config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS videos (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_user_id  INTEGER NOT NULL,
    chat_id           INTEGER NOT NULL,
    source_url        TEXT NOT NULL,
    platform          TEXT,
    title             TEXT,
    uploader          TEXT,
    duration_seconds  INTEGER,
    filesize_bytes    INTEGER,
    resolution        TEXT,
    upload_date       TEXT,
    telegram_file_id  TEXT,
    status            TEXT NOT NULL,
    error_message     TEXT,
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_user ON videos(telegram_user_id);
CREATE INDEX IF NOT EXISTS idx_videos_platform ON videos(platform);
"""


@contextmanager
def get_conn():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    with get_conn() as conn:
        conn.executescript(SCHEMA)


def insert_video(
    *,
    telegram_user_id: int,
    chat_id: int,
    source_url: str,
    platform: str | None,
    status: str,
    title: str | None = None,
    uploader: str | None = None,
    duration_seconds: int | None = None,
    filesize_bytes: int | None = None,
    resolution: str | None = None,
    upload_date: str | None = None,
    telegram_file_id: str | None = None,
    error_message: str | None = None,
) -> int:
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO videos (
                telegram_user_id, chat_id, source_url, platform, title, uploader,
                duration_seconds, filesize_bytes, resolution, upload_date,
                telegram_file_id, status, error_message, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                telegram_user_id,
                chat_id,
                source_url,
                platform,
                title,
                uploader,
                duration_seconds,
                filesize_bytes,
                resolution,
                upload_date,
                telegram_file_id,
                status,
                error_message,
                datetime.now(timezone.utc).isoformat(),
            ),
        )
        return cur.lastrowid


def get_stats(telegram_user_id: int) -> dict:
    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT
                COUNT(*) FILTER (WHERE status = 'success') AS total_success,
                COUNT(*) FILTER (WHERE status = 'failed') AS total_failed,
                COALESCE(SUM(filesize_bytes) FILTER (WHERE status = 'success'), 0) AS total_bytes
            FROM videos WHERE telegram_user_id = ?
            """,
            (telegram_user_id,),
        ).fetchone()
        platform_rows = conn.execute(
            """
            SELECT platform, COUNT(*) AS count FROM videos
            WHERE telegram_user_id = ? AND status = 'success'
            GROUP BY platform ORDER BY count DESC
            """,
            (telegram_user_id,),
        ).fetchall()
    return {
        "total_success": row["total_success"],
        "total_failed": row["total_failed"],
        "total_bytes": row["total_bytes"],
        "by_platform": {r["platform"]: r["count"] for r in platform_rows},
    }


def list_recent(telegram_user_id: int, limit: int = 10) -> list[sqlite3.Row]:
    with get_conn() as conn:
        return conn.execute(
            """
            SELECT * FROM videos
            WHERE telegram_user_id = ? AND status = 'success'
            ORDER BY id DESC LIMIT ?
            """,
            (telegram_user_id, limit),
        ).fetchall()
