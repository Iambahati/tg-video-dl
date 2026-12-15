// One download job: resolve the link, save each media file to R2, log it in D1, and
// send it back to the chat (as a Telegram upload when it fits, as a signed link otherwise).

import { linkSecret, limits } from './config.js';
import { findSaved, insertVideo, setFileId } from './db.js';
import { UserFacingError, guessType, resolveMedia } from './extractors.js';
import { signedUrl } from './links.js';
import { TooLargeError, contentTypeFor, fmtBytes, objectKey, pickExtension, putResponse, sha256Hex } from './storage.js';
import { BOT_UPLOAD_LIMIT, fileIdOf, tg } from './telegram.js';

const PHOTO_LIMIT = 10 * 1024 * 1024; // sendPhoto cap

/**
 * @param {{chatId:number, userId:number|null, replyTo:number, statusId:number|null,
 *          link:{platform:string,label:string,postId:string|null,url:string,direct?:boolean},
 *          sourceUrl:string, baseUrl:string}} job
 */
export async function processJob(job, env) {
  const bot = tg(env);
  const { chatId, link } = job;
  const status = (text) => (job.statusId ? bot.editMessageText(chatId, job.statusId, text) : null);

  try {
    // Already saved? Re-send the stored copy instead of downloading again.
    const saved = await findSaved(env.DB, link.url);
    if (saved.length && (await allExist(env.BUCKET, saved))) {
      await status(`♻️ Already saved, sending your copy…`);
      await deliver(job, env, saved);
      if (job.statusId) await bot.deleteMessage(chatId, job.statusId);
      return { cached: true, count: saved.length };
    }

    await status(`⏳ Fetching from ${link.label}…`);
    const { items, via } = await resolveMedia(link, env);
    const { maxBytes, maxItems } = limits(env);
    const picked = items.slice(0, maxItems);
    const hash = await sha256Hex(link.url);

    const rows = [];
    for (let i = 0; i < picked.length; i++) {
      const item = picked[i];
      await status(picked.length > 1 ? `⬇️ Saving ${i + 1} of ${picked.length} to R2…` : '⬇️ Saving to R2…');
      const res = item.response || (await fetchMedia(item.url));
      const ct = res.headers.get('content-type');
      const ext = pickExtension(item.filename, ct);
      const contentType = contentTypeFor(ext, ct);
      const key = objectKey({ platform: link.platform, postId: link.postId, hash, index: i, count: picked.length, ext });
      const meta = item.meta || {};
      const obj = await putResponse(env.BUCKET, key, res, {
        maxBytes,
        httpMetadata: { contentType, contentDisposition: `inline; filename="${key.split('/').pop()}"` },
        customMetadata: {
          source: job.sourceUrl,
          platform: link.platform,
          via,
          chat: String(chatId),
          ...(meta.title ? { title: meta.title.slice(0, 200) } : {}),
        },
      });
      const row = {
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
      };
      row.id = await insertVideo(env.DB, row);
      rows.push(row);
    }

    await status('📤 Sending…');
    await deliver(job, env, rows);
    if (job.statusId) await bot.deleteMessage(chatId, job.statusId);
    return { cached: false, count: rows.length };
  } catch (err) {
    const msg =
      err instanceof UserFacingError
        ? err.userMessage
        : err instanceof TooLargeError
          ? `${err.message} Raise MAX_FILESIZE_MB if you want it anyway.`
          : 'Something went wrong while saving that. Check the Worker logs (wrangler tail).';
    console.error('job failed', job.sourceUrl, err?.stack || err);
    await insertVideo(env.DB, {
      telegram_user_id: job.userId,
      chat_id: chatId,
      source_url: job.sourceUrl,
      normalized_url: link.url,
      platform: link.label,
      status: 'failed',
      error_message: String(err?.message || err).slice(0, 500),
    }).catch(() => {});
    if (job.statusId) await bot.editMessageText(chatId, job.statusId, `❌ ${msg}`);
    else await bot.sendMessage(chatId, `❌ ${msg}`, { reply_parameters: { message_id: job.replyTo } });
    return { error: msg };
  }
}

async function fetchMedia(url) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 tg-video-dl' } });
  } catch {
    throw new UserFacingError("Couldn't download the media file.", { retryable: true });
  }
  if (!res.ok || !res.body) throw new UserFacingError(`Downloading the media file failed (HTTP ${res.status}).`);
  return res;
}

async function allExist(bucket, rows) {
  for (const r of rows) if (!(await bucket.head(r.r2_key))) return false;
  return true;
}

/** Sends each saved row to the chat and remembers Telegram's file_id for instant re-sends. */
export async function deliver(job, env, rows) {
  const bot = tg(env);
  const { linkTtlSeconds } = limits(env);
  const secret = linkSecret(env);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const kind = guessType(row.r2_key, row.content_type) || 'document';
    const watch = await signedUrl(job.baseUrl, row.r2_key, secret, { ttlSeconds: linkTtlSeconds });
    const download = await signedUrl(job.baseUrl, row.r2_key, secret, { ttlSeconds: linkTtlSeconds, download: true });
    const buttons = canUseButtons(job.baseUrl)
      ? { inline_keyboard: [[{ text: '▶️ Watch', url: watch }, { text: '⬇️ Download', url: download }]] }
      : undefined;
    const caption = captionFor(job, row, i, rows.length);
    const extra = { caption, reply_parameters: { message_id: job.replyTo, allow_sending_without_reply: true }, reply_markup: buttons };

    const size = row.filesize_bytes || 0;
    const sendable = kind === 'photo' ? size <= PHOTO_LIMIT : size <= BOT_UPLOAD_LIMIT;
    if (!sendable) {
      const text =
        `${caption}\n\n📦 ${fmtBytes(size)} is over Telegram's ${kind === 'photo' ? '10' : '50'} MB bot upload limit, ` +
        `so it's saved in R2 only. Links work for ${Math.round(linkTtlSeconds / 86400)} days; /recent makes fresh ones.` +
        (buttons ? '' : `\n\nWatch: ${watch}\nDownload: ${download}`);
      await bot.sendMessage(job.chatId, text, { reply_parameters: extra.reply_parameters, reply_markup: buttons });
      continue;
    }

    let sent = null;
    if (row.telegram_file_id) {
      sent = await bot.sendMedia(kind, job.chatId, row.telegram_file_id, extra).catch(() => null);
    }
    if (!sent) {
      const obj = await env.BUCKET.get(row.r2_key);
      if (!obj) throw new Error(`R2 object missing: ${row.r2_key}`);
      const blob = new Blob([await obj.arrayBuffer()], { type: row.content_type || 'application/octet-stream' });
      const media = { blob, filename: row.r2_key.split('/').pop() };
      try {
        sent = await bot.sendMedia(kind, job.chatId, media, extra);
      } catch (e) {
        // Telegram rejects some formats as video/photo; a document upload always works.
        if (kind === 'document') throw e;
        sent = await bot.sendMedia('document', job.chatId, media, extra);
      }
    }
    const fid = fileIdOf(sent);
    if (fid && row.id && fid !== row.telegram_file_id) await setFileId(env.DB, row.id, fid);
  }
}

function captionFor(job, row, i, n) {
  const head = `${job.link.label}${n > 1 ? ` (${i + 1}/${n})` : ''}`;
  const title = row.title ? `\n${row.title}` : '';
  const text = `${head}${title}\n${job.sourceUrl}`;
  return text.length > 1000 ? text.slice(0, 999) + '…' : text;
}

// Telegram only accepts https URL buttons on public hosts.
function canUseButtons(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return u.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.)/.test(u.hostname);
  } catch {
    return false;
  }
}
