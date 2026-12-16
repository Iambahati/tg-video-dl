// Minimal Telegram Bot API client for Workers.

import type { Env, MediaKind, TgMessage } from './types.ts';

type Params = Record<string, unknown>;
export type UploadFile = { blob: Blob; filename: string };

export const BOT_UPLOAD_LIMIT = 49 * 1024 * 1024; // Bot API upload cap is 50 MB; keep a margin for the multipart overhead

export class TelegramError extends Error {
  status: number;
  description: string;

  constructor(method: string, status: number, description: string) {
    super(`Telegram ${method} failed (${status}): ${description}`);
    this.status = status;
    this.description = description;
  }
}

export function tg(env: Env) {
  const base = `${env.TELEGRAM_API_BASE || 'https://api.telegram.org'}/bot${env.TELEGRAM_BOT_TOKEN}`;

  async function call<T = TgMessage>(method: string, params: Params, files?: Record<string, UploadFile>): Promise<T> {
    let body: FormData | string;
    let headers: Record<string, string> | undefined;
    if (files) {
      const form = new FormData();
      body = form;
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
      for (const [field, { blob, filename }] of Object.entries(files)) form.append(field, blob, filename);
    } else {
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify(params);
    }
    const res = await fetch(`${base}/${method}`, { method: 'POST', headers, body });
    let data: { ok: boolean; result: T; error_code?: number; description?: string };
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
    sendMessage: (chat_id: number, text: string, extra: Params = {}) =>
      call('sendMessage', { chat_id, text, link_preview_options: { is_disabled: true }, ...extra }),
    editMessageText: (chat_id: number, message_id: number, text: string, extra: Params = {}) =>
      call<TgMessage | true>('editMessageText', { chat_id, message_id, text, link_preview_options: { is_disabled: true }, ...extra }).catch(
        (e) => {
          // "message is not modified" and deleted status messages aren't worth failing a job over.
          if (e instanceof TelegramError && e.status === 400) return null;
          throw e;
        }
      ),
    deleteMessage: (chat_id: number, message_id: number) => call<boolean>('deleteMessage', { chat_id, message_id }).catch(() => null),
    sendChatAction: (chat_id: number, action: string) => call<boolean>('sendChatAction', { chat_id, action }).catch(() => null),
    /** kind: video | photo | document | audio | animation. media: file_id string or { blob, filename }. */
    sendMedia(kind: MediaKind, chat_id: number, media: string | UploadFile, extra: Params = {}) {
      const method = { video: 'sendVideo', photo: 'sendPhoto', audio: 'sendAudio', animation: 'sendAnimation', document: 'sendDocument' }[kind];
      const field = kind;
      const params: Params = { chat_id, ...extra };
      if (kind === 'video') params.supports_streaming = true;
      if (typeof media === 'string') return call(method, { ...params, [field]: media });
      return call(method, params, { [field]: media });
    },
    answerCallbackQuery: (callback_query_id: string, text?: string) =>
      call<boolean>('answerCallbackQuery', { callback_query_id, ...(text ? { text } : {}) }).catch(() => null),
    setWebhook: (url: string, secret_token: string) =>
      call<boolean>('setWebhook', {
        url,
        secret_token,
        allowed_updates: ['message', 'channel_post', 'callback_query', 'inline_query'],
        drop_pending_updates: false,
      }),
  };
}

/** file_id of whatever media Telegram returned for a sent message. */
export function fileIdOf(msg: TgMessage | null | undefined): string | null {
  if (!msg) return null;
  if (msg.video) return msg.video.file_id;
  if (msg.photo) return msg.photo[msg.photo.length - 1].file_id;
  if (msg.animation) return msg.animation.file_id;
  if (msg.document) return msg.document.file_id;
  if (msg.audio) return msg.audio.file_id;
  return null;
}
