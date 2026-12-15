// D1 queries. Mirrors db.py so /stats and /recent behave like the Python bot.

const now = () => new Date().toISOString();

export async function insertVideo(db, row) {
  const cols = [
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
    'created_at',
  ];
  const values = cols.map((c) => (c === 'created_at' ? now() : row[c] ?? (c === 'media_index' ? 0 : null)));
  const res = await db
    .prepare(`INSERT INTO videos (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .bind(...values)
    .run();
  return res.meta?.last_row_id;
}

export async function setFileId(db, id, fileId) {
  await db.prepare('UPDATE videos SET telegram_file_id = ? WHERE id = ?').bind(fileId, id).run();
}

/** Successful saves of the same post, oldest first per media item. */
export async function findSaved(db, normalizedUrl) {
  const { results } = await db
    .prepare(
      `SELECT * FROM videos WHERE normalized_url = ? AND status = 'success' AND r2_key IS NOT NULL
       ORDER BY created_at DESC, media_index ASC`
    )
    .bind(normalizedUrl)
    .all();
  if (!results.length) return [];
  // Keep only the newest save of each media item.
  const seen = new Set();
  return results
    .filter((r) => (seen.has(r.media_index) ? false : seen.add(r.media_index)))
    .sort((a, b) => a.media_index - b.media_index);
}

// Channel posts have no sender, so fall back to the chat when there's no user ID.
function owner(userId, chatId) {
  return userId != null ? ['telegram_user_id = ?', userId] : ['chat_id = ?', chatId];
}

export async function getStats(db, userId, chatId) {
  const [where, val] = owner(userId, chatId);
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'success') AS total_success,
         COUNT(*) FILTER (WHERE status = 'failed') AS total_failed,
         COALESCE(SUM(filesize_bytes) FILTER (WHERE status = 'success'), 0) AS total_bytes
       FROM videos WHERE ${where}`
    )
    .bind(val)
    .first();
  const { results } = await db
    .prepare(
      `SELECT platform, COUNT(*) AS count FROM videos
       WHERE ${where} AND status = 'success'
       GROUP BY platform ORDER BY count DESC`
    )
    .bind(val)
    .all();
  return {
    total_success: row?.total_success ?? 0,
    total_failed: row?.total_failed ?? 0,
    total_bytes: row?.total_bytes ?? 0,
    by_platform: Object.fromEntries(results.map((r) => [r.platform, r.count])),
  };
}

export async function listRecent(db, userId, chatId, limit = 10) {
  const [where, val] = owner(userId, chatId);
  const { results } = await db
    .prepare(
      `SELECT * FROM videos WHERE ${where} AND status = 'success'
       ORDER BY id DESC LIMIT ?`
    )
    .bind(val, limit)
    .all();
  return results;
}
