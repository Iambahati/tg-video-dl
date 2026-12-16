// One download job: resolve the link, save each media file to R2, log it in D1, and
// send it back to the chat (as a Telegram upload when it fits, as a signed link otherwise).

import { linkSecret, limits } from './config.ts';
import { findSaved, insertVideo, setFileId } from './db.ts';
import { UserFacingError, WakingUpError, guessType, resolveMedia } from './extractors.ts';
import { handleDeadJob, reportFailure } from './failures.ts';
import { claim, inflightKey, release } from './inflight.ts';
import { checkStorage } from './library.ts';
import { signedUrl } from './links.ts';
import { contentDisposition, defaultPrefs, fileName, loadPrefs, variantOf } from './prefs.ts';
import { TooLargeError, contentTypeFor, fmtBytes, objectKey, pickExtension, putResponse, sha256Hex } from './storage.ts';
import { BOT_UPLOAD_LIMIT, fileIdOf, tg } from './telegram.ts';
import type { UploadFile } from './telegram.ts';
import type { Env, Job, MediaKind, SavedRow, TgMessage } from './types.ts';

export type JobResult = { cached: boolean; count: number } | { error: string } | { retryAfter: number } | { waiting: true };

export interface JobOptions {
  /** The queue will run this job again, so a sleeping yt-dlp machine needn't hold it open. */
  canWait?: boolean;
  /** Seconds before the queue tries again. */
  retryDelay?: number;
}

const PHOTO_LIMIT = 10 * 1024 * 1024; // sendPhoto cap

export async function processJob(job: Job, env: Env, opts: JobOptions = {}): Promise<JobResult> {
  const bot = tg(env);
  const { chatId, link } = job;
  const status = (text: string) => (job.statusId ? bot.editMessageText(chatId, job.statusId, text) : null);
  let lock: string | null = null;

  try {
    // Settings as they were when the link was sent (older queued jobs: as they are now).
    const prefs = job.prefs || (await loadPrefs(env, chatId));
    job.prefs = prefs;
    const variant = await variantOf(prefs);
    const isDefault = variant === (await variantOf(defaultPrefs(env)));

    // Already saved with these settings? Re-send the stored copy instead of downloading again.
    const saved = await findSaved(env.DB, link.url, variant, isDefault);
    if (saved.length && (await allExist(env.BUCKET, saved))) {
      await status(`♻️ Already saved, sending your copy…`);
      await deliver(job, env, saved);
      if (job.statusId) await bot.deleteMessage(chatId, job.statusId);
      return { cached: true, count: saved.length };
    }

    // The same link with the same settings already downloading for another message? Wait for it.
    const key = inflightKey(link.url, variant);
    if (!(await claim(env, key, job))) {
      await status('⏳ This link is already being saved for an earlier message. It will come here too when that finishes.');
      return { waiting: true };
    }
    lock = key;

    await status(`⏳ Fetching from ${link.label}…`);
    const { items, via } = await resolveMedia(link, env, { deferWake: !!opts.canWait, prefs });
    const { maxBytes, maxItems } = limits(env);
    const picked = items.slice(0, maxItems);
    const hash = await sha256Hex(link.url);

    const rows: SavedRow[] = [];
    for (let i = 0; i < picked.length; i++) {
      const item = picked[i];
      await status(picked.length > 1 ? `⬇️ Saving ${i + 1} of ${picked.length} to R2…` : '⬇️ Saving to R2…');
      const res = item.response || (await fetchMedia(item.url));
      const ct = res.headers.get('content-type');
      const ext = pickExtension(item.filename, ct);
      const contentType = contentTypeFor(ext, ct);
      const key = objectKey({
        platform: link.platform,
        postId: link.postId,
        hash,
        index: i,
        count: picked.length,
        ext,
        variant: isDefault ? undefined : variant,
      });
      const meta = item.meta || {};
      const kind = guessType(`x.${ext}`, contentType) || item.type;
      const name =
        item.named && item.filename
          ? item.filename
          : fileName(prefs.filenames, {
              title: meta.title,
              author: meta.uploader,
              service: link.platform,
              id: meta.id || link.postId,
              width: meta.width,
              height: meta.height,
              codec: meta.vcodec,
              ext,
              audio: kind === 'audio',
            }).replace(/(\.[a-z0-9]+)$/i, picked.length > 1 ? ` ${i + 1}$1` : '$1');
      const obj = await putResponse(env.BUCKET, key, res, {
        maxBytes,
        httpMetadata: { contentType, contentDisposition: contentDisposition('inline', name) },
        customMetadata: {
          filename: name,
          source: job.sourceUrl,
          platform: link.platform,
          via,
          ...(item.node ? { node: item.node } : {}),
          chat: String(chatId),
          ...(meta.title ? { title: meta.title.slice(0, 200) } : {}),
        },
      });
      const row: SavedRow = {
        telegram_user_id: job.userId,
        chat_id: chatId,
        source_url: job.sourceUrl,
        normalized_url: link.url,
        platform: link.label,
        title: meta.title || null,
        uploader: meta.uploader || null,
        duration_seconds: meta.duration ? Math.round(meta.duration) : null,
        filesize_bytes: obj.size,
        resolution: meta.width && meta.height ? `${meta.width}x${meta.height}` : null,
        upload_date: meta.uploadDate || null,
        r2_key: key,
        content_type: contentType,
        media_index: i,
        status: 'success',
        node: item.node || null,
        variant,
      };
      row.id = await insertVideo(env.DB, row);
      rows.push(row);
    }

    await status('📤 Sending…');
    await deliver(job, env, rows);
    if (job.statusId) await bot.deleteMessage(chatId, job.statusId);
    // Anyone who sent the same link meanwhile gets the same files.
    for (const waiter of await release(env, lock, job)) {
      try {
        await deliver(waiter, env, rows);
        if (waiter.statusId) await bot.deleteMessage(waiter.chatId, waiter.statusId);
      } catch (e) {
        console.error('could not send to a waiting chat', waiter.chatId, e);
      }
    }
    lock = null;
    await checkStorage(env).catch((e) => console.error('storage check failed', e));
    return { cached: false, count: rows.length };
  } catch (err) {
    if (err instanceof WakingUpError && opts.canWait) {
      const delay = opts.retryDelay ?? 30;
      await status(`😴 ${err.userMessage} Your link is waiting in the queue; I'll try again in ${delay} seconds.`);
      return { retryAfter: delay };
    }
    const msg =
      err instanceof UserFacingError
        ? err.userMessage
        : err instanceof TooLargeError
          ? `${err.message} Raise MAX_FILESIZE_MB if you want it anyway.`
          : 'Something went wrong while saving that. Check the Worker logs (wrangler tail).';
    console.error('job failed', job.sourceUrl, err instanceof Error ? err.stack : err);
    await insertVideo(env.DB, {
      telegram_user_id: job.userId,
      chat_id: chatId,
      source_url: job.sourceUrl,
      normalized_url: link.url,
      platform: link.label,
      status: 'failed',
      error_message: String(err instanceof Error ? err.message : err).slice(0, 500),
    }).catch(() => {});
    await reportFailure(env, job, msg);
    if (lock) for (const waiter of await release(env, lock, job)) await reportFailure(env, waiter, msg).catch(() => {});
    return { error: msg };
  }
}

/** The queue gave up on this job (dead-letter queue): free its claim and tell everyone waiting. */
export async function giveUp(job: Job, env: Env, attempts: number): Promise<void> {
  const variant = await variantOf(job.prefs || defaultPrefs(env));
  const waiters = await release(env, inflightKey(job.link.url, variant), job).catch(() => [] as Job[]);
  await handleDeadJob(env, job, attempts);
  for (const w of waiters) await handleDeadJob(env, w, attempts).catch(() => {});
}

async function fetchMedia(url: string | undefined): Promise<Response> {
  if (!url) throw new UserFacingError('The extractor returned no media link.');
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 tg-video-dl' } });
  } catch {
    throw new UserFacingError("Couldn't download the media file.", { retryable: true });
  }
  if (!res.ok || !res.body) throw new UserFacingError(`Downloading the media file failed (HTTP ${res.status}).`);
  return res;
}

async function allExist(bucket: R2Bucket, rows: SavedRow[]): Promise<boolean> {
  for (const r of rows) if (!(await bucket.head(r.r2_key))) return false;
  return true;
}

/** Sends each saved row to the chat and remembers Telegram's file_id for instant re-sends. */
export async function deliver(job: Job, env: Env, rows: SavedRow[]): Promise<void> {
  const bot = tg(env);
  const { linkTtlSeconds } = limits(env);
  const secret = linkSecret(env);
  const sendAs = job.prefs?.sendAs || 'auto';
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const guessed: MediaKind = guessType(row.r2_key, row.content_type) || 'document';
    // "Send as file" keeps the original file (no Telegram re-compression); photos stay photos.
    const kind: MediaKind = sendAs === 'file' && guessed !== 'photo' ? 'document' : guessed;
    const watch = await signedUrl(job.baseUrl, row.r2_key, secret, { ttlSeconds: linkTtlSeconds });
    const download = await signedUrl(job.baseUrl, row.r2_key, secret, { ttlSeconds: linkTtlSeconds, download: true });
    const buttons = fileKeyboard(job.baseUrl, watch, download, row.id);
    const caption = captionFor(job, row, i, rows.length);
    const extra = { caption, reply_parameters: { message_id: job.replyTo, allow_sending_without_reply: true }, reply_markup: buttons };

    const size = row.filesize_bytes || 0;
    const sendable = sendAs !== 'link' && (kind === 'photo' ? size <= PHOTO_LIMIT : size <= BOT_UPLOAD_LIMIT);
    if (!sendable) {
      const why =
        sendAs === 'link'
          ? `📦 ${fmtBytes(size)}, saved in R2 (your settings send links only).`
          : `📦 ${fmtBytes(size)} is over Telegram's ${kind === 'photo' ? '10' : '50'} MB bot upload limit, so it's saved in R2 only.`;
      const text =
        `${caption}\n\n${why} Links work for ${Math.round(linkTtlSeconds / 86400)} days; /recent makes fresh ones.` +
        (buttons ? '' : `\n\nWatch: ${watch}\nDownload: ${download}`);
      await bot.sendMessage(job.chatId, text, { reply_parameters: extra.reply_parameters, reply_markup: buttons });
      continue;
    }

    let sent: TgMessage | null = null;
    if (row.telegram_file_id) {
      sent = await bot.sendMedia(kind, job.chatId, row.telegram_file_id, extra).catch(() => null);
    }
    if (!sent) {
      const obj = await env.BUCKET.get(row.r2_key);
      if (!obj) throw new Error(`R2 object missing: ${row.r2_key}`);
      const blob = new Blob([await obj.arrayBuffer()], { type: row.content_type || 'application/octet-stream' });
      const media: UploadFile = { blob, filename: obj.customMetadata?.filename || row.r2_key.split('/').pop() || 'file' };
      try {
        sent = await bot.sendMedia(kind, job.chatId, media, extra);
      } catch (e) {
        // Telegram rejects some formats as video/photo; a document upload always works.
        if (kind === 'document') throw e;
        sent = await bot.sendMedia('document', job.chatId, media, extra);
      }
    }
    const fid = fileIdOf(sent);
    if (fid && row.id && fid !== row.telegram_file_id) await setFileId(env.DB, row.id, fid, sentKind(sent));
  }
}

function captionFor(job: Job, row: SavedRow, i: number, n: number): string {
  const head = `${job.link.label}${n > 1 ? ` (${i + 1}/${n})` : ''}`;
  const title = row.title ? `\n${row.title}` : '';
  const text = `${head}${title}\n${job.sourceUrl}`;
  return text.length > 1000 ? text.slice(0, 999) + '…' : text;
}

/** Watch / Download (when the links can be buttons) and Delete under each saved file. */
export function fileKeyboard(baseUrl: string, watch: string, download: string, id: number | undefined) {
  const rows: { text: string; url?: string; callback_data?: string }[][] = [];
  if (canUseButtons(baseUrl)) rows.push([{ text: '▶️ Watch', url: watch }, { text: '⬇️ Download', url: download }]);
  if (id) rows.push([{ text: '🗑 Delete from R2', callback_data: `rm:${id}` }]);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

function sentKind(msg: TgMessage | null): MediaKind | null {
  if (!msg) return null;
  if (msg.video) return 'video';
  if (msg.photo) return 'photo';
  if (msg.animation) return 'animation';
  if (msg.audio) return 'audio';
  if (msg.document) return 'document';
  return null;
}

// Telegram only accepts https URL buttons on public hosts.
function canUseButtons(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.)/.test(u.hostname);
  } catch {
    return false;
  }
}
