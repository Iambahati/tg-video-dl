// D1 queries. Mirrors db.py so /stats and /recent behave like the Python bot.

import type { SavedRow, VideoRow } from './types.ts';

const now = () => new Date().toISOString();

export async function insertVideo(db: D1Database, row: VideoRow): Promise<number | undefined> {
  const cols: (keyof VideoRow)[] = [
    'telegram_user_id',
    'chat_id',
    'source_url',
    'normalized_url',
    'platform',
    'title',
    'uploader',
    'duration_seconds',
    'filesize_bytes',
    'resolution',
    'upload_date',
    'telegram_file_id',
    'r2_key',
    'content_type',
    'media_index',
    'status',
    'error_message',
    'node',
    'variant',
    'created_at',
  ];
  const values = cols.map((c) => (c === 'created_at' ? now() : row[c] ?? (c === 'media_index' ? 0 : null)));
  const res = await db
    .prepare(`INSERT INTO videos (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .bind(...values)
    .run();
  return res.meta?.last_row_id;
}

export async function setFileId(db: D1Database, id: number, fileId: string, kind: string | null = null): Promise<void> {
  await db.prepare('UPDATE videos SET telegram_file_id = ?, telegram_kind = ? WHERE id = ?').bind(fileId, kind, id).run();
}

/** Successful saves of the same post, oldest first per media item. */
/** Saved copies made with these settings. Files saved before /settings existed count as the defaults. */
export async function findSaved(db: D1Database, normalizedUrl: string, variant: string, isDefault = false): Promise<SavedRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM videos WHERE normalized_url = ? AND (variant = ? OR (? AND variant IS NULL))
       AND status = 'success' AND r2_key IS NOT NULL
       ORDER BY created_at DESC, media_index ASC`
    )
    .bind(normalizedUrl, variant, isDefault ? 1 : 0)
    .all<SavedRow>();
  if (!results.length) return [];
  // Keep only the newest save of each media item.
  const seen = new Set<number>();
  return results
    .filter((r) => {
      const i = r.media_index ?? 0;
      if (seen.has(i)) return false;
      seen.add(i);
      return true;
    })
    .sort((a, b) => (a.media_index ?? 0) - (b.media_index ?? 0));
}

// Channel posts have no sender, so fall back to the chat when there's no user ID.
function owner(userId: number | null, chatId: number): [string, number] {
  return userId != null ? ['telegram_user_id = ?', userId] : ['chat_id = ?', chatId];
}

export async function getStats(db: D1Database, userId: number | null, chatId: number) {
  const [where, val] = owner(userId, chatId);
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('success', 'deleted')) AS total_success,
         COUNT(*) FILTER (WHERE status = 'failed') AS total_failed,
         COALESCE(SUM(filesize_bytes) FILTER (WHERE status = 'success'), 0) AS total_bytes
       FROM videos WHERE ${where}`
    )
    .bind(val)
    .first<{ total_success: number; total_failed: number; total_bytes: number }>();
  const { results } = await db
    .prepare(
      `SELECT platform, COUNT(*) AS count FROM videos
       WHERE ${where} AND status = 'success'
       GROUP BY platform ORDER BY count DESC`
    )
    .bind(val)
    .all<{ platform: string; count: number }>();
  return {
    total_success: row?.total_success ?? 0,
    total_failed: row?.total_failed ?? 0,
    total_bytes: row?.total_bytes ?? 0,
    by_platform: Object.fromEntries(results.map((r) => [r.platform, r.count])),
  };
}

export async function listRecent(db: D1Database, userId: number | null, chatId: number, limit = 10): Promise<VideoRow[]> {
  const [where, val] = owner(userId, chatId);
  const { results } = await db
    .prepare(
      `SELECT * FROM videos WHERE ${where} AND status = 'success'
       ORDER BY id DESC LIMIT ?`
    )
    .bind(val, limit)
    .all<VideoRow>();
  return results;
}
