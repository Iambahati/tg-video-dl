// /settings: an inline-keyboard menu in Telegram for the download settings in prefs.ts.
// Tapping a setting shows its choices; tapping a choice saves it to D1 and goes back.

import { isAuthorized } from './config.ts';
import { PREF_KEYS, PREF_SPECS, defaultPrefs, loadPrefs, savePrefs, valueLabel, type PrefKey, type Prefs } from './prefs.ts';
import { tg } from './telegram.ts';
import type { Env, TgCallbackQuery } from './types.ts';

type Button = { text: string; callback_data: string };
type Keyboard = { inline_keyboard: Button[][] };

const PREFIX = 'st';

export function settingsText(p: Prefs, note = ''): string {
  const lines = ['⚙️ Download settings for this chat. Tap one to change it.'];
  for (const section of ['Video', 'Audio', 'File'] as const) {
    lines.push('', `${section}:`);
    for (const key of PREF_KEYS) {
      if (PREF_SPECS[key].section !== section) continue;
      lines.push(`  ${PREF_SPECS[key].label}: ${valueLabel(key, p[key])}`);
    }
  }
  lines.push('', 'For one link, start with /audio or /mute instead of changing Mode.');
  if (note) lines.push('', note);
  return lines.join('\n');
}

export function mainKeyboard(p: Prefs): Keyboard {
  const buttons = PREF_KEYS.map((key) => ({
    text: `${PREF_SPECS[key].label}: ${valueLabel(key, p[key])}`,
    callback_data: `${PREFIX}:o:${key}`,
  }));
  const rows: Button[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push([{ text: '↩️ Reset all', callback_data: `${PREFIX}:r` }]);
  return { inline_keyboard: rows };
}

export function choiceKeyboard(key: PrefKey, p: Prefs): Keyboard {
  const values = PREF_SPECS[key].values as readonly unknown[];
  const buttons = values.map((v, i) => ({
    text: `${p[key] === v ? '✅ ' : ''}${valueLabel(key, v)}`,
    callback_data: `${PREFIX}:s:${key}:${i}`,
  }));
  const perRow = values.length > 6 ? 4 : 3;
  const rows: Button[][] = [];
  for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
  rows.push([{ text: '⬅️ Back', callback_data: `${PREFIX}:b` }]);
  return { inline_keyboard: rows };
}

const HELP: Partial<Record<PrefKey, string>> = {
  mode: 'auto: video with sound. audio: sound only. mute: video without sound.',
  quality: "If the post doesn't have this quality, the next best is picked.",
  codec: 'h264 plays everywhere (up to 1080p). av1 is best quality and supports 8K. vp9 is like av1 but bigger. The next best is picked if yours isn\'t there.',
  container: 'auto: mp4 for h264, webm for av1 and vp9. Only mp4 plays inside Telegram; the others arrive as files.',
  h265: 'Higher quality from TikTok and others, but some phones and apps can\'t play it.',
  gif: 'Looping Twitter/X videos become real GIFs. GIFs are big and lower quality.',
  audioFormat: 'best keeps the original audio; the others are converted, with some quality loss.',
  audioBitrate: 'Only used when converting. Over 128 kb/s rarely sounds better, it only adds size.',
  betterAudio: 'In audio mode, picks the highest quality YouTube audio when it\'s offered.',
  dubLang: 'Uses a dubbed YouTube audio track in this language when there is one.',
  tiktokFullAudio: 'In audio mode, saves the original sound without the poster\'s changes.',
  subtitles: 'Adds subtitles in this language to the file when the post has them.',
  metadata: 'Adds the title and author to the file.',
  filenames: 'classic: site_id_1920x1080_h264.mp4. basic: Title - Author (1080p, h264).mp4. pretty adds the site, nerdy adds the site and ID.',
  sendAs: 'auto: a Telegram video when it fits under 50 MB, else links. file: an uncompressed file. link: only Watch/Download links.',
};

/** Handles a tap on the /settings menu. Returns false if the tap wasn't for this menu. */
export async function handleSettingsCallback(cq: TgCallbackQuery, env: Env): Promise<boolean> {
  const data = cq.data || '';
  if (!data.startsWith(`${PREFIX}:`)) return false;
  const bot = tg(env);
  const msg = cq.message;
  if (!msg || !isAuthorized(env, { message_id: msg.message_id, chat: msg.chat, from: cq.from })) {
    await bot.answerCallbackQuery(cq.id, 'Not allowed.');
    return true;
  }
  const chatId = msg.chat.id;
  let prefs = await loadPrefs(env, chatId);
  const [, action, key, index] = data.split(':');
  const show = (text: string, keyboard: Keyboard) => bot.editMessageText(chatId, msg.message_id, text, { reply_markup: keyboard });

  if (action === 'o' && isKey(key)) {
    await show(`${PREF_SPECS[key].label}: ${valueLabel(key, prefs[key])}\n\n${HELP[key] || ''}`.trim(), choiceKeyboard(key, prefs));
    await bot.answerCallbackQuery(cq.id);
    return true;
  }
  if (action === 's' && isKey(key)) {
    const values = PREF_SPECS[key].values as readonly unknown[];
    const value = values[Number(index)];
    if (value !== undefined) {
      prefs = { ...prefs, [key]: value } as Prefs;
      await savePrefs(env, chatId, prefs);
    }
    await show(settingsText(prefs, `Saved: ${PREF_SPECS[key].label} is ${valueLabel(key, prefs[key])}.`), mainKeyboard(prefs));
    await bot.answerCallbackQuery(cq.id, 'Saved');
    return true;
  }
  if (action === 'r') {
    prefs = defaultPrefs(env);
    await savePrefs(env, chatId, prefs);
    await show(settingsText(prefs, 'Back to the defaults.'), mainKeyboard(prefs));
    await bot.answerCallbackQuery(cq.id, 'Reset');
    return true;
  }
  await show(settingsText(prefs), mainKeyboard(prefs));
  await bot.answerCallbackQuery(cq.id);
  return true;
}

const isKey = (k: string | undefined): k is PrefKey => !!k && (PREF_KEYS as string[]).includes(k);
