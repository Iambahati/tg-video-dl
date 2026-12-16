// Failed links: each failure is kept in D1 with its job, so the chat gets a Retry button and
// /failed lists what's left. Jobs that keep crashing land in the dead-letter queue and are
// reported here too, instead of disappearing.

import { isAuthorized } from './config.ts';
import { tg } from './telegram.ts';
import type { Env, Job, TgCallbackQuery } from './types.ts';

const now = () => new Date().toISOString();

export interface FailureRow {
  id: number;
  chat_id: number;
  source_url: string;
  platform: string | null;
  error: string;
  job: string;
  created_at: string;
  retried_at: string | null;
}

export async function recordFailure(env: Env, job: Job, error: string): Promise<number | undefined> {
  const res = await env.DB.prepare(
    'INSERT INTO failures (chat_id, source_url, platform, error, job, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(job.chatId, job.sourceUrl, job.link.label, error.slice(0, 500), JSON.stringify(job), now())
    .run();
  return res.meta?.last_row_id;
}

export const retryKeyboard = (id: number | undefined) =>
  id ? { inline_keyboard: [[{ text: '🔁 Retry', callback_data: `rt:${id}` }]] } : undefined;

/** Tells the chat a link failed, with a Retry button, on its status message when it still has one. */
export async function reportFailure(env: Env, job: Job, message: string): Promise<void> {
  const bot = tg(env);
  const id = await recordFailure(env, job, message).catch((e) => {
    console.error('could not record failure', e);
    return undefined;
  });
  const text = `❌ ${message}`;
  const reply_markup = retryKeyboard(id);
  const edited = job.statusId ? await bot.editMessageText(job.chatId, job.statusId, text, { reply_markup }) : null;
  if (!edited) {
    await bot.sendMessage(job.chatId, text, {
      reply_markup,
      reply_parameters: { message_id: job.replyTo, allow_sending_without_reply: true },
    });
  }
}

/** A job the queue gave up on after its retries (the dead-letter queue). */
export async function handleDeadJob(env: Env, job: Job, attempts: number): Promise<void> {
  console.error('job gave up after retries', job.sourceUrl, attempts);
  await reportFailure(env, job, `Saving this kept failing, so I stopped after ${attempts} tries. Tap Retry to try once more.`);
}

export async function listFailures(env: Env, chatId: number, limit = 10): Promise<FailureRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM failures WHERE chat_id = ? AND retried_at IS NULL
     AND created_at > ? ORDER BY id DESC LIMIT ?`
  )
    .bind(chatId, new Date(Date.now() - 30 * 86400_000).toISOString(), limit)
    .all<FailureRow>();
  return results;
}

export async function failedText(env: Env, chatId: number) {
  const rows = await listFailures(env, chatId);
  if (!rows.length) return { text: 'Nothing has failed in the last 30 days.', reply_markup: undefined };
  const lines = rows.map((r, i) => `${i + 1}. ${r.platform || 'Link'}: ${r.source_url}\n   ${r.error}`);
  return {
    text: `${rows.length} failed in the last 30 days, newest first:\n\n${lines.join('\n\n')}`,
    reply_markup: { inline_keyboard: rows.map((r, i) => [{ text: `🔁 Retry ${i + 1} (${r.platform || 'link'})`, callback_data: `rt:${r.id}` }]) },
  };
}

/** The Retry button: puts the same job back on the queue and marks the failure as retried. */
export async function handleRetryCallback(cq: TgCallbackQuery, env: Env, enqueue: (job: Job) => Promise<void>): Promise<void> {
  const bot = tg(env);
  const msg = cq.message;
  if (!msg || !isAuthorized(env, { message_id: msg.message_id, chat: msg.chat, from: cq.from })) {
    await bot.answerCallbackQuery(cq.id, 'Not allowed.');
    return;
  }
  const id = Number((cq.data || '').split(':')[1]);
  const row = await env.DB.prepare('SELECT * FROM failures WHERE id = ? AND chat_id = ?').bind(id, msg.chat.id).first<FailureRow>();
  if (!row) {
    await bot.answerCallbackQuery(cq.id, 'That failure is gone.');
    return;
  }
  // Claim it, so two taps don't queue it twice.
  const claimed = await env.DB.prepare('UPDATE failures SET retried_at = ? WHERE id = ? AND retried_at IS NULL').bind(now(), id).run();
  if (!claimed.meta?.changes) {
    await bot.answerCallbackQuery(cq.id, 'Already trying again.');
    return;
  }
  const old = JSON.parse(row.job) as Job;
  // From /failed the list message stays; a failed status message becomes the new status.
  const onStatus = msg.text?.startsWith('❌');
  const status = onStatus ? msg : await bot.sendMessage(msg.chat.id, `⏳ Queued again: ${old.link.label}`);
  if (onStatus) await bot.editMessageText(msg.chat.id, msg.message_id, `⏳ Queued again: ${old.link.label}`);
  const job: Job = { ...old, id: crypto.randomUUID(), statusId: status?.message_id ?? null };
  await enqueue(job);
  await bot.answerCallbackQuery(cq.id, 'Trying again');
}
