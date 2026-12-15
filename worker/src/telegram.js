// Minimal Telegram Bot API client for Workers.

export const BOT_UPLOAD_LIMIT = 49 * 1024 * 1024; // Bot API upload cap is 50 MB; keep a margin for the multipart overhead

export class TelegramError extends Error {
  constructor(method, status, description) {
    super(`Telegram ${method} failed (${status}): ${description}`);
    this.status = status;
    this.description = description;
  }
}

export function tg(env) {
  const base = `${env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${env.TELEGRAM_BOT_TOKEN}`;

  async function call(method, params, files) {
    let body;
    let headers;
    if (files) {
      body = new FormData();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
      for (const [field, { blob, filename }] of Object.entries(files)) body.append(field, blob, filename);
    } else {
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify(params);
    }
    const res = await fetch(`${base}/${method}`, { method: 'POST', headers, body });
    let data;
    try {
      data = await res.json();
    } catch {
      throw new TelegramError(method, res.status, 'non-JSON response');
    }
    if (!data.ok) throw new TelegramError(method, data.error_code || res.status, data.description || 'unknown');
    return data.result;
  }

  return {
    call,
    sendMessage: (chat_id, text, extra = {}) =>
      call('sendMessage', { chat_id, text, link_preview_options: { is_disabled: true }, ...extra }),
    editMessageText: (chat_id, message_id, text, extra = {}) =>
      call('editMessageText', { chat_id, message_id, text, link_preview_options: { is_disabled: true }, ...extra }).catch(
        (e) => {
          // "message is not modified" and deleted status messages aren't worth failing a job over.
          if (e instanceof TelegramError && e.status === 400) return null;
          throw e;
        }
      ),
    deleteMessage: (chat_id, message_id) => call('deleteMessage', { chat_id, message_id }).catch(() => null),
    sendChatAction: (chat_id, action) => call('sendChatAction', { chat_id, action }).catch(() => null),
    /** kind: video | photo | document | audio. media: file_id string or { blob, filename }. */
    sendMedia(kind, chat_id, media, extra = {}) {
      const method = { video: 'sendVideo', photo: 'sendPhoto', audio: 'sendAudio' }[kind] || 'sendDocument';
      const field = { video: 'video', photo: 'photo', audio: 'audio' }[kind] || 'document';
      const params = { chat_id, ...extra };
      if (kind === 'video') params.supports_streaming = true;
      if (typeof media === 'string') return call(method, { ...params, [field]: media });
      return call(method, params, { [field]: media });
    },
    setWebhook: (url, secret_token) =>
      call('setWebhook', {
        url,
        secret_token,
        allowed_updates: ['message', 'channel_post'],
        drop_pending_updates: false,
      }),
  };
}

/** file_id of whatever media Telegram returned for a sent message. */
export function fileIdOf(msg) {
  if (!msg) return null;
  if (msg.video) return msg.video.file_id;
  if (msg.photo) return msg.photo[msg.photo.length - 1].file_id;
  if (msg.animation) return msg.animation.file_id;
  if (msg.document) return msg.document.file_id;
  if (msg.audio) return msg.audio.file_id;
  return null;
}
