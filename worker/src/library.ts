// What's saved: /storage, the 80% warning, age cleanup and the Delete button; /find; inline
// sharing (@yourbot in any chat); and the Monday summary.

import { isAuthorized, limits, linkSecret } from './config.ts';
import { signedUrl } from './links.ts';
import { alertChat } from './monitor.ts';
import { fmtBytes, guessType } from './storage.ts';
import { tg } from './telegram.ts';
import type { Env, TgCallbackQuery, TgInlineQuery, VideoRow } from './types.ts';

const now = () => new Date().toISOString();
const DAY = 86400_000;
const ids = (s?: string) =>
  (s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

// ---- storage -----------------------------------------------------------------------

export function storageLimit(env: Env): number {
  return (Number(env.STORAGE_LIMIT_GB) || 10) * 1024 ** 3;
}

export function keepDays(env: Env): number | null {
  const d = Number(env.KEEP_DAYS);
  return d > 0 ? d : null;
}

export async function storageUsed(env: Env): Promise<{ bytes: number; files: number; oldest: string | null }> {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(filesize_bytes), 0) AS bytes, COUNT(*) AS files, MIN(created_at) AS oldest
     FROM videos WHERE status = 'success' AND r2_key IS NOT NULL`
  ).first<{ bytes: number; files: number; oldest: string | null }>();
  return { bytes: r?.bytes ?? 0, files: r?.files ?? 0, oldest: r?.oldest ?? null };
}

async function getState(env: Env, key: string): Promise<string | null> {
  const r = await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

async function setState(env: Env, key: string, value: string | null): Promise<void> {
  if (value === null) await env.DB.prepare('DELETE FROM state WHERE key = ?').bind(key).run();
  else
    await env.DB.prepare(
      'INSERT INTO state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    )
      .bind(key, value, now())
      .run();
}

const pct = (used: number, limit: number) => Math.round((used / limit) * 100);
const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

/** Warns once when R2 passes 80% of STORAGE_LIMIT_GB, and again only after it drops below 70%. */
export async function checkStorage(env: Env): Promise<string | null> {
  const { bytes } = await storageUsed(env);
  const limit = storageLimit(env);
  const warned = await getState(env, 'storage_warned');
  if (bytes >= limit * 0.8 && !warned) {
    const chat = alertChat(env);
    const text =
      `⚠️ R2 is ${pct(bytes, limit)}% full: ${fmtBytes(bytes)} of ${fmtBytes(limit)}.\n\n` +
      (keepDays(env)
        ? `Files older than ${keepDays(env)} days are deleted every night. `
        : 'Nothing is deleted on its own yet. Set KEEP_DAYS to delete old files every night, or ') +
      'use /storage to see the biggest files and delete them.';
    if (chat) await tg(env).sendMessage(Number(chat), text);
    await setState(env, 'storage_warned', now());
    return text;
  }
  if (warned && bytes < limit * 0.7) await setState(env, 'storage_warned', null);
  return null;
}

async function deleteRows(env: Env, rows: { id: number; r2_key: string }[]): Promise<number> {
  const keys = [...new Set(rows.map((r) => r.r2_key))];
  for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
  const stamp = now();
  // Every row that points at a deleted object, so no copy is offered again.
  for (let i = 0; i < keys.length; i += 50) {
    const part = keys.slice(i, i + 50);
    await env.DB.prepare(
      `UPDATE videos SET status = 'deleted', deleted_at = ? WHERE status = 'success' AND r2_key IN (${part.map(() => '?').join(',')})`
    )
      .bind(stamp, ...part)
      .run();
  }
  return keys.length;
}

/** Deletes files older than KEEP_DAYS from R2 (runs every night). */
export async function cleanup(env: Env): Promise<{ files: number; bytes: number }> {
  const days = keepDays(env);
  if (!days) return { files: 0, bytes: 0 };
  const cutoff = new Date(Date.now() - days * DAY).toISOString();
  let files = 0;
  let bytes = 0;
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT id, r2_key, filesize_bytes FROM videos WHERE status = 'success' AND r2_key IS NOT NULL AND created_at < ? LIMIT 500`
    )
      .bind(cutoff)
      .all<{ id: number; r2_key: string; filesize_bytes: number | null }>();
    if (!results.length) break;
    files += await deleteRows(env, results);
    bytes += results.reduce((n, r) => n + (r.filesize_bytes || 0), 0);
    if (results.length < 500) break;
  }
  if (files) console.log(`cleanup: deleted ${files} files older than ${days} days (${fmtBytes(bytes)})`);
  return { files, bytes };
}

export async function storageMessage(env: Env) {
  const { bytes, files: count, oldest } = await storageUsed(env);
  const limit = storageLimit(env);
  const days = keepDays(env);
  const { results: big } = await env.DB.prepare(
    `SELECT id, title, source_url, platform, filesize_bytes FROM videos
     WHERE status = 'success' AND r2_key IS NOT NULL ORDER BY filesize_bytes DESC LIMIT 5`
  ).all<{ id: number; title: string | null; source_url: string; platform: string; filesize_bytes: number }>();
  const lines = [
    `R2: ${fmtBytes(bytes)} of ${fmtBytes(limit)} (${pct(bytes, limit)}%), ${files(count)}.`,
    oldest ? `Oldest from ${oldest.slice(0, 10)}.` : '',
    days ? `Files older than ${days} days are deleted every night.` : 'Old files are kept until you delete them (KEEP_DAYS turns on the nightly cleanup).',
  ].filter(Boolean);
  if (big.length) {
    lines.push('', 'Biggest files:');
    big.forEach((r, i) => lines.push(`${i + 1}. ${fmtBytes(r.filesize_bytes || 0)}: ${(r.title || r.source_url).slice(0, 80)}`));
  }
  return {
    text: lines.join('\n'),
    reply_markup: big.length
      ? { inline_keyboard: big.map((r, i) => [{ text: `🗑 Delete ${i + 1} (${fmtBytes(r.filesize_bytes || 0)})`, callback_data: `rm:${r.id}` }]) }
      : undefined,
  };
}

/** The Delete button: asks once, then removes the file from R2. The copy in Telegram stays. */
export async function handleDeleteCallback(cq: TgCallbackQuery, env: Env): Promise<void> {
  const bot = tg(env);
  const msg = cq.message;
  if (!msg || !isAuthorized(env, { message_id: msg.message_id, chat: msg.chat, from: cq.from })) {
    await bot.answerCallbackQuery(cq.id, 'Not allowed.');
    return;
  }
  const [action, rawId] = (cq.data || '').split(':');
  const id = Number(rawId);
  const row = await env.DB.prepare('SELECT id, r2_key, status, title, filesize_bytes FROM videos WHERE id = ?')
    .bind(id)
    .first<{ id: number; r2_key: string | null; status: string; title: string | null; filesize_bytes: number | null }>();
  const keyboard = (msg as { reply_markup?: { inline_keyboard: { text: string; url?: string; callback_data?: string }[][] } }).reply_markup;
  const others = (keyboard?.inline_keyboard || []).filter((r) => !r.some((b) => b.callback_data?.endsWith(`:${id}`)));
  const setKeyboard = (rows: typeof others) =>
    bot.call('editMessageReplyMarkup', { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: rows } }).catch(() => null);

  if (!row || !row.r2_key || row.status !== 'success') {
    await setKeyboard(others);
    await bot.answerCallbackQuery(cq.id, 'Already deleted from R2.');
    return;
  }
  if (action === 'rm') {
    // Swap this file's button for a confirmation, keeping the other buttons as they are.
    const rows = (keyboard?.inline_keyboard || []).map((r) =>
      r.some((b) => b.callback_data === `rm:${id}`)
        ? [
            { text: `Delete ${fmtBytes(row.filesize_bytes || 0)} for good`, callback_data: `rmy:${id}` },
            { text: 'Keep', callback_data: `rmn:${id}` },
          ]
        : r
    );
    await setKeyboard(rows.length ? rows : [[{ text: 'Delete for good', callback_data: `rmy:${id}` }, { text: 'Keep', callback_data: `rmn:${id}` }]]);
    await bot.answerCallbackQuery(cq.id);
    return;
  }
  if (action === 'rmn') {
    const rows = (keyboard?.inline_keyboard || []).map((r) =>
      r.some((b) => b.callback_data === `rmn:${id}`) ? [{ text: '🗑 Delete from R2', callback_data: `rm:${id}` }] : r
    );
    await setKeyboard(rows);
    await bot.answerCallbackQuery(cq.id, 'Kept');
    return;
  }
  if (action === 'rmy') {
    await deleteRows(env, [{ id, r2_key: row.r2_key }]);
    // Its Watch/Download links stop working, so drop those buttons too.
    await setKeyboard(msg.text?.startsWith('R2:') ? others : []);
    await bot.answerCallbackQuery(cq.id, 'Deleted from R2. The copy in this chat stays.');
  }
}

// ---- /find ---------------------------------------------------------------------------

/** Saved files whose title, author or link contain every word, newest first. */
export async function searchSaved(env: Env, words: string[], opts: { userId: number | null; chatId: number; limit?: number; offset?: number; withFileId?: boolean }): Promise<VideoRow[]> {
  const where = [`status = 'success'`, `r2_key IS NOT NULL`];
  const binds: unknown[] = [];
  if (opts.userId != null) {
    where.push('telegram_user_id = ?');
    binds.push(opts.userId);
  } else {
    where.push('chat_id = ?');
    binds.push(opts.chatId);
  }
  if (opts.withFileId) where.push('telegram_file_id IS NOT NULL');
  for (const w of words.slice(0, 5)) {
    const like = `%${w.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    where.push(`(title LIKE ? ESCAPE '\\' OR uploader LIKE ? ESCAPE '\\' OR source_url LIKE ? ESCAPE '\\' OR platform LIKE ? ESCAPE '\\')`);
    binds.push(like, like, like, like);
  }
  const { results } = await env.DB.prepare(`SELECT * FROM videos WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...binds, opts.limit ?? 10, opts.offset ?? 0)
    .all<VideoRow>();
  return results;
}

const esc = (s: unknown): string => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A list of saved files with fresh Watch / Download links (HTML), used by /recent and /find. */
export async function rowsHtml(env: Env, rows: VideoRow[], baseUrl: string): Promise<string> {
  const { linkTtlSeconds } = limits(env);
  const parts: string[] = [];
  for (const r of rows) {
    const title = r.title || r.source_url;
    let line = `[${esc(r.platform)}] ${esc(title)}${r.uploader ? ` · ${esc(r.uploader)}` : ''}\n${esc(r.source_url)}`;
    if (r.r2_key) {
      const w = await signedUrl(baseUrl, r.r2_key, linkSecret(env), { ttlSeconds: linkTtlSeconds });
      const d = await signedUrl(baseUrl, r.r2_key, linkSecret(env), { ttlSeconds: linkTtlSeconds, download: true });
      line += `\n<a href="${esc(w)}">Watch</a> · <a href="${esc(d)}">Download</a> · ${fmtBytes(r.filesize_bytes || 0)}`;
    }
    parts.push(line);
  }
  return parts.join('\n\n');
}

// ---- inline sharing --------------------------------------------------------------------

const INLINE_PAGE = 20;

/** @yourbot <words> in any chat: your saved files that Telegram already has, ready to send. */
export async function handleInlineQuery(q: TgInlineQuery, env: Env): Promise<void> {
  const bot = tg(env);
  const allowed = ids(env.ALLOWED_USER_ID).includes(String(q.from.id));
  const offset = Number(q.offset) || 0;
  const rows = allowed
    ? await searchSaved(env, q.query.split(/\s+/).filter(Boolean), { userId: q.from.id, chatId: q.from.id, limit: INLINE_PAGE, offset, withFileId: true })
    : [];
  const results = rows.map(inlineResult).filter(Boolean);
  await bot
    .call('answerInlineQuery', {
      inline_query_id: q.id,
      results,
      is_personal: true,
      cache_time: 10,
      next_offset: rows.length === INLINE_PAGE ? String(offset + INLINE_PAGE) : '',
    })
    .catch((e) => console.error('answerInlineQuery failed', e));
}

export function inlineResult(r: VideoRow): Record<string, unknown> | null {
  if (!r.telegram_file_id || !r.id) return null;
  const kind = r.telegram_kind || guessType(r.r2_key, r.content_type) || 'document';
  const title = (r.title || `${r.platform || 'Saved'} file`).slice(0, 100);
  const caption = `${r.title ? `${r.title}\n` : ''}${r.source_url}`.slice(0, 1000);
  const base = { id: String(r.id), caption };
  const description = [r.platform, r.uploader, r.filesize_bytes ? fmtBytes(r.filesize_bytes) : null].filter(Boolean).join(' · ');
  switch (kind) {
    case 'video':
      return { ...base, type: 'video', video_file_id: r.telegram_file_id, title, description };
    case 'photo':
      return { ...base, type: 'photo', photo_file_id: r.telegram_file_id, title, description };
    case 'audio':
      return { ...base, type: 'audio', audio_file_id: r.telegram_file_id };
    case 'animation':
      return { ...base, type: 'mpeg4_gif', mpeg4_file_id: r.telegram_file_id, title };
    default:
      return { ...base, type: 'document', document_file_id: r.telegram_file_id, title, description };
  }
}

// ---- Monday summary --------------------------------------------------------------------

export async function weeklySummary(env: Env, at = new Date()): Promise<string | null> {
  if (/^(off|0|false|no)$/i.test(env.WEEKLY_SUMMARY || '')) return null;
  const since = new Date(at.getTime() - 7 * DAY).toISOString();
  const saved = await env.DB.prepare(
    `SELECT COUNT(*) AS files, COALESCE(SUM(filesize_bytes), 0) AS bytes FROM videos WHERE status IN ('success', 'deleted') AND created_at >= ?`
  )
    .bind(since)
    .first<{ files: number; bytes: number }>();
  const { results: byPlatform } = await env.DB.prepare(
    `SELECT platform, COUNT(*) AS n FROM videos WHERE status IN ('success', 'deleted') AND created_at >= ? GROUP BY platform ORDER BY n DESC`
  )
    .bind(since)
    .all<{ platform: string; n: number }>();
  const failed = await env.DB.prepare(`SELECT COUNT(*) AS n FROM failures WHERE created_at >= ? AND retried_at IS NULL`)
    .bind(since)
    .first<{ n: number }>();
  const cleaned = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(filesize_bytes), 0) AS bytes FROM videos WHERE status = 'deleted' AND deleted_at >= ?`
  )
    .bind(since)
    .first<{ n: number; bytes: number }>();
  const { results: down } = await env.DB.prepare(`SELECT name, changed_at FROM nodes WHERE status = 'down' ORDER BY name`).all<{
    name: string;
    changed_at: string;
  }>();
  const { bytes } = await storageUsed(env);
  const limit = storageLimit(env);

  const lines = [`📅 Your week, ${since.slice(0, 10)} to ${at.toISOString().slice(0, 10)}`, ''];
  lines.push(
    saved?.files
      ? `Saved: ${files(saved.files)}, ${fmtBytes(saved.bytes)} (${byPlatform.map((p) => `${p.platform || 'other'} ${p.n}`).join(', ')}).`
      : 'Saved: nothing this week.'
  );
  lines.push(failed?.n ? `Failed: ${failed.n}. /failed lists them with Retry buttons.` : 'Failed: none.');
  lines.push(`Storage: ${fmtBytes(bytes)} of ${fmtBytes(limit)} (${pct(bytes, limit)}%).`);
  if (cleaned?.n) lines.push(`Deleted: ${files(cleaned.n)}, freeing ${fmtBytes(cleaned.bytes)}.`);
  if (down.length) lines.push(`Machines down: ${down.map((d) => `${d.name} since ${d.changed_at.slice(0, 10)}`).join(', ')}.`);
  const text = lines.join('\n');
  const chat = alertChat(env);
  if (chat) await tg(env).sendMessage(Number(chat), text);
  return text;
}
