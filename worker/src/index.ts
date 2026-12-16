// Cloudflare Worker entry point.
//   POST /telegram        Telegram webhook (checked with the secret-token header)
//   GET  /f/<key>?sig=…   stream or download a saved file from R2 (signed, expiring)
//   POST /setup-webhook   points Telegram at this Worker (needs the bot token as X-Setup-Key)
//   queue consumer        does the actual downloads, so the webhook answers instantly
//   cron (every 5 min)    checks the yt-dlp machines and alerts the channel when one drops
//   cron (03:00 daily)    deletes files older than KEEP_DAYS and warns when R2 is 80% full
//   cron (Mon 06:00 UTC)  the weekly summary
//   dead-letter queue     jobs that kept failing: reported with a Retry button
//   YtdlpContainer        Durable Object that runs yt-dlp on Cloudflare Containers

import { isAuthorized, limits, linkSecret, webhookSecret } from './config.ts';
import { getStats, listRecent } from './db.ts';
import { failedText, handleRetryCallback } from './failures.ts';
import { giveUp, processJob } from './job.ts';
import { checkStorage, cleanup, handleDeleteCallback, handleInlineQuery, rowsHtml, searchSaved, storageMessage, weeklySummary } from './library.ts';
import { verifySigned } from './links.ts';
import { monitorNodes, nodesText } from './monitor.ts';
import { PLATFORM_LABELS, extractLinks } from './platforms.ts';
import { contentDisposition, loadPrefs, type Prefs } from './prefs.ts';
import { handleSettingsCallback, mainKeyboard, settingsText } from './settings.ts';
import { fmtBytes } from './storage.ts';
import { tg } from './telegram.ts';
import type { Env, Job, TgMessage, TgUpdate } from './types.ts';

export { YtdlpContainer } from './container.ts';

// Must match [triggers] crons in wrangler.toml.
const DAILY_CRON = '0 3 * * *';
const WEEKLY_CRON = '0 6 * * 1';

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/telegram' && request.method === 'POST') return await webhook(request, env, ctx);
      if (url.pathname.startsWith('/f/') && (request.method === 'GET' || request.method === 'HEAD'))
        return await serveFile(request, env);
      if (url.pathname === '/setup-webhook' && request.method === 'POST') return await setupWebhook(request, env);
      if (url.pathname === '/') return new Response('tg-video-dl worker is running\n');
      return new Response('Not found\n', { status: 404 });
    } catch (err) {
      console.error('fetch error', err instanceof Error ? err.stack : err);
      return new Response('Internal error\n', { status: 500 });
    }
  },

  async queue(batch, env): Promise<void> {
    // Jobs that used up their retries arrive here from the dead-letter queue.
    if (batch.queue.endsWith('-failed')) {
      for (const msg of batch.messages) {
        try {
          await giveUp(msg.body, env, msg.attempts);
        } catch (err) {
          console.error('could not report a dead job', err instanceof Error ? err.stack : err);
        }
        msg.ack();
      }
      return;
    }
    const { wakeRetries, wakeRetrySeconds } = limits(env);
    for (const msg of batch.messages) {
      try {
        // While a sleeping yt-dlp machine (e.g. Render's free plan) wakes, the job goes back
        // on the queue for a later try; the last try waits for the machine instead.
        const result = await processJob(msg.body, env, { canWait: msg.attempts <= wakeRetries, retryDelay: wakeRetrySeconds });
        if ('retryAfter' in result) msg.retry({ delaySeconds: result.retryAfter });
        else msg.ack();
      } catch (err) {
        // processJob reports its own errors to the chat; this is for crashes (e.g. D1 down).
        console.error('queue job crashed', err instanceof Error ? err.stack : err);
        msg.retry();
      }
    }
  },

  async scheduled(controller, env): Promise<void> {
    try {
      if (controller.cron === DAILY_CRON) {
        await cleanup(env);
        await checkStorage(env);
      } else if (controller.cron === WEEKLY_CRON) {
        await weeklySummary(env);
      } else {
        const r = await monitorNodes(env);
        console.log('node check', r.checks.map((c) => `${c.node.name}:${c.ok ? 'up' : 'down'}`).join(' '), r.alerts);
      }
    } catch (e) {
      console.error(`cron ${controller.cron} failed`, e instanceof Error ? e.stack : e);
    }
  },
} satisfies ExportedHandler<Env, Job>;

// ---- webhook ----------------------------------------------------------------

async function webhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const expected = await webhookSecret(env);
  if (request.headers.get('x-telegram-bot-api-secret-token') !== expected) {
    return new Response('Forbidden\n', { status: 403 });
  }
  let update: TgUpdate;
  try {
    update = await request.json();
  } catch {
    return new Response('Bad request\n', { status: 400 });
  }
  const msg = update.message || update.channel_post;
  // Always answer 200, otherwise Telegram keeps re-sending the same update.
  if (update.callback_query) {
    const cq = update.callback_query;
    const prefix = (cq.data || '').split(':')[0];
    try {
      if (prefix === 'rt') await handleRetryCallback(cq, env, (job) => enqueue(job, env, ctx));
      else if (prefix === 'rm' || prefix === 'rmy' || prefix === 'rmn') await handleDeleteCallback(cq, env);
      else await handleSettingsCallback(cq, env);
    } catch (err) {
      console.error('button tap failed', err instanceof Error ? err.stack : err);
      await tg(env).answerCallbackQuery(cq.id, 'Something went wrong.');
    }
  }
  if (update.inline_query) {
    try {
      await handleInlineQuery(update.inline_query, env);
    } catch (err) {
      console.error('inline query failed', err instanceof Error ? err.stack : err);
    }
  }
  if (msg) {
    try {
      await handleMessage(msg, env, ctx, publicBase(request, env));
    } catch (err) {
      console.error('handleMessage failed', err instanceof Error ? err.stack : err);
    }
  }
  return new Response('ok');
}

async function enqueue(job: Job, env: Env, ctx: ExecutionContext): Promise<void> {
  if (env.JOBS) await env.JOBS.send(job);
  else ctx.waitUntil(processJob(job, env)); // no queue bound: run in the background (fine for short clips)
}

function publicBase(request: Request, env: Env): string {
  return env.PUBLIC_BASE_URL || new URL(request.url).origin;
}

async function handleMessage(msg: TgMessage, env: Env, ctx: ExecutionContext, baseUrl: string): Promise<unknown> {
  const bot = tg(env);
  const chatId = msg.chat.id;
  const text = msg.text || msg.caption || '';
  const command = text.match(/^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i)?.[1]?.toLowerCase();

  if (!isAuthorized(env, msg)) {
    if (command === 'start' || command === 'id') {
      await bot.sendMessage(
        chatId,
        `This bot is private.\nYour user ID: ${msg.from?.id ?? 'n/a'}\nThis chat's ID: ${chatId}\n\n` +
          'If this is your bot, add your user ID to ALLOWED_USER_ID (or this chat ID to ALLOWED_CHAT_IDS for a channel).'
      );
    }
    return;
  }

  if (command === 'start' || command === 'help') return bot.sendMessage(chatId, helpText());
  if (command === 'id') return bot.sendMessage(chatId, `Your user ID: ${msg.from?.id ?? 'n/a'}\nThis chat's ID: ${chatId}`);
  if (command === 'stats') return bot.sendMessage(chatId, await statsText(env, msg));
  if (command === 'recent') return sendRecent(env, msg, baseUrl);
  if (command === 'nodes') return bot.sendMessage(chatId, await nodesText(env));
  if (command === 'failed') {
    const f = await failedText(env, chatId);
    return bot.sendMessage(chatId, f.text, { reply_markup: f.reply_markup });
  }
  if (command === 'storage') {
    const s = await storageMessage(env);
    return bot.sendMessage(chatId, s.text, { reply_markup: s.reply_markup });
  }
  if (command === 'find') {
    const words = text.replace(/^\/\S+\s*/, '').split(/\s+/).filter(Boolean);
    if (!words.length) return bot.sendMessage(chatId, 'Put what to look for after /find, like /find cat video. It searches titles, authors and links.');
    const rows = await searchSaved(env, words, { userId: msg.from?.id ?? null, chatId });
    if (!rows.length) return bot.sendMessage(chatId, `Nothing saved matches "${words.join(' ')}".`);
    return bot.sendMessage(chatId, await rowsHtml(env, rows, baseUrl), { parse_mode: 'HTML' });
  }
  if (command === 'settings') {
    const prefs = await loadPrefs(env, chatId);
    return bot.sendMessage(chatId, settingsText(prefs), { reply_markup: mainKeyboard(prefs) });
  }
  // /audio <link> and /mute <link> change the mode for this message only.
  const modeOverride: Prefs['mode'] | null = command === 'audio' ? 'audio' : command === 'mute' ? 'mute' : command === 'video' ? 'auto' : null;

  const links = extractLinks(msg);
  if (!links.length) {
    if (msg.chat.type === 'private')
      await bot.sendMessage(chatId, `${modeOverride ? `Put the link after /${command}. ` : ''}Send me a link to a post.\n\n${supportedLine()}`);
    return;
  }

  const { maxLinksPerMessage } = limits(env);
  const saved = await loadPrefs(env, chatId);
  const prefs = modeOverride ? { ...saved, mode: modeOverride } : saved;
  for (const link of links.slice(0, maxLinksPerMessage)) {
    const status = await bot.sendMessage(chatId, `⏳ Queued: ${link.label}`, {
      reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
    });
    const job: Job = {
      chatId,
      userId: msg.from?.id ?? null,
      replyTo: msg.message_id,
      statusId: status?.message_id ?? null,
      link,
      sourceUrl: link.url,
      baseUrl,
      prefs,
      id: crypto.randomUUID(),
    };
    await enqueue(job, env, ctx);
  }
  if (links.length > maxLinksPerMessage) {
    await bot.sendMessage(chatId, `I took the first ${maxLinksPerMessage} links; send the rest in another message.`);
  }
}

function supportedLine(): string {
  return `Supported: ${Object.values(PLATFORM_LABELS).join(', ')}`;
}

function helpText(): string {
  return (
    "Paste a link and I'll save the video to R2 and send it back here.\n\n" +
    `${supportedLine()}\n\n` +
    'Files up to 50 MB arrive as Telegram videos. Bigger ones come as Watch / Download links to your R2 copy.\n\n' +
    'To share a saved video in any chat, type @ and this bot\'s name there, then a word from its title.\n\n' +
    'Commands:\n/settings - quality, codec, audio format, subtitles, file names and more\n/audio <link> - save only the sound\n/mute <link> - save the video without sound\n/find <words> - search what you have saved\n/recent - last 10 downloads, with fresh links\n/failed - links that failed, with Retry buttons\n/storage - how full R2 is, and the biggest files\n/stats - your download stats\n/nodes - which download machines are online\n/id - show your user and chat IDs'
  );
}

async function statsText(env: Env, msg: TgMessage): Promise<string> {
  const s = await getStats(env.DB, msg.from?.id ?? null, msg.chat.id);
  const lines = [`Downloaded: ${s.total_success} (failed: ${s.total_failed})`, `Stored in R2: ${fmtBytes(s.total_bytes)}`];
  const entries = Object.entries(s.by_platform);
  if (entries.length) {
    lines.push('', 'By platform:');
    for (const [p, c] of entries) lines.push(`  ${p || 'unknown'}: ${c}`);
  }
  return lines.join('\n');
}

async function sendRecent(env: Env, msg: TgMessage, baseUrl: string) {
  const bot = tg(env);
  const rows = await listRecent(env.DB, msg.from?.id ?? null, msg.chat.id, 10);
  if (!rows.length) return bot.sendMessage(msg.chat.id, 'No downloads yet.');
  return bot.sendMessage(msg.chat.id, await rowsHtml(env, rows, baseUrl), { parse_mode: 'HTML' });
}

// ---- signed file links --------------------------------------------------------

async function serveFile(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const key = await verifySigned(url, linkSecret(env));
  if (!key) return new Response('This link is invalid or has expired. Send /recent to the bot for a fresh one.\n', { status: 403 });

  const isHead = request.method === 'HEAD';
  const hasRange = request.headers.has('range');
  const obj = isHead
    ? await env.BUCKET.head(key)
    : await env.BUCKET.get(key, { range: hasRange ? request.headers : undefined, onlyIf: request.headers });
  if (!obj) return new Response('Not found\n', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', 'private, max-age=3600');
  const name = obj.customMetadata?.filename || key.split('/').pop() || 'file';
  headers.set('content-disposition', contentDisposition(url.searchParams.get('dl') ? 'attachment' : 'inline', name));

  if (isHead) {
    headers.set('content-length', String(obj.size));
    return new Response(null, { headers });
  }
  if (!('body' in obj)) return new Response(null, { status: 304, headers }); // onlyIf not met
  const body = (obj as R2ObjectBody).body;

  if (hasRange && obj.range) {
    const range = obj.range as { offset?: number; length?: number; suffix?: number };
    let { offset, length } = range;
    if (range.suffix !== undefined) {
      offset = obj.size - range.suffix;
      length = range.suffix;
    }
    offset ??= 0;
    length ??= obj.size - offset;
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set('content-length', String(length));
    return new Response(body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(body, { headers });
}

// ---- one-time webhook setup ------------------------------------------------------

async function setupWebhook(request: Request, env: Env): Promise<Response> {
  const given = request.headers.get('x-setup-key') || '';
  const token = env.TELEGRAM_BOT_TOKEN || '';
  if (!token || given.length !== token.length || !timingSafeEqual(given, token)) {
    return new Response('Forbidden\n', { status: 403 });
  }
  const base = publicBase(request, env);
  const result = await tg(env).setWebhook(`${base}/telegram`, await webhookSecret(env));
  await tg(env)
    .call('setMyCommands', {
      commands: [
        { command: 'settings', description: 'Quality, codec, audio, subtitles, file names' },
        { command: 'audio', description: 'Save only the sound of a link' },
        { command: 'mute', description: 'Save a video without sound' },
        { command: 'find', description: 'Search what you have saved' },
        { command: 'recent', description: 'Last 10 downloads with fresh links' },
        { command: 'failed', description: 'Links that failed, with Retry buttons' },
        { command: 'storage', description: 'How full R2 is, and the biggest files' },
        { command: 'stats', description: 'Download stats' },
        { command: 'nodes', description: 'Which download machines are online' },
        { command: 'id', description: 'Show your user and chat IDs' },
        { command: 'help', description: 'How to use the bot' },
      ],
    })
    .catch(() => null);
  return Response.json({ ok: true, webhook: `${base}/telegram`, result });
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
