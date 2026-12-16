// Settings derived from env. Only TELEGRAM_BOT_TOKEN and ALLOWED_USER_ID are required,
// the same two values the Python bot uses; the webhook and link secrets are derived from
// the bot token unless you set WEBHOOK_SECRET / LINK_SECRET explicitly.

import { sha256Hex } from './storage.ts';
import type { Env, TgMessage } from './types.ts';

const ids = (s: string | undefined): string[] =>
  String(s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export async function webhookSecret(env: Env): Promise<string> {
  if (env.WEBHOOK_SECRET) return env.WEBHOOK_SECRET;
  // Telegram allows A-Z a-z 0-9 _ - ; hex fits.
  return (await sha256Hex(`webhook:${env.TELEGRAM_BOT_TOKEN}`)).slice(0, 48);
}

export function linkSecret(env: Env): string {
  return env.LINK_SECRET || `links:${env.TELEGRAM_BOT_TOKEN}`;
}

/**
 * Private chats and groups: the sender must be in ALLOWED_USER_ID.
 * Channels (posts have no sender): the channel must be in ALLOWED_CHAT_IDS.
 */
export function isAuthorized(env: Env, msg: TgMessage): boolean {
  const users = ids(env.ALLOWED_USER_ID);
  const chats = ids(env.ALLOWED_CHAT_IDS);
  if (msg.from && users.includes(String(msg.from.id))) return true;
  if (msg.chat && chats.includes(String(msg.chat.id))) return true;
  return false;
}

export function limits(env: Env) {
  return {
    maxBytes: (Number(env.MAX_FILESIZE_MB) || 500) * 1024 * 1024,
    linkTtlSeconds: (Number(env.LINK_TTL_DAYS) || 7) * 86400,
    maxItems: Number(env.MAX_ITEMS_PER_POST) || 10,
    maxLinksPerMessage: 5,
    // Tries put back on the queue while a sleeping yt-dlp machine wakes. Keep below
    // max_retries in wrangler.toml so the final try can still wait for it.
    wakeRetries: Number(env.WAKE_RETRIES ?? 3),
    wakeRetrySeconds: Number(env.WAKE_RETRY_SECONDS) || 30,
  };
}
