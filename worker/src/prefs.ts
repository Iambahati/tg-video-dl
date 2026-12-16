// Download settings, modelled on cobalt's settings pages, kept per chat in D1 and changed with
// /settings in Telegram. The same settings go to the yt-dlp service and, when it's on, to cobalt.

import { sha256Hex } from './storage.ts';
import type { Env } from './types.ts';

export interface Prefs {
  /** auto: video with sound; audio: sound only; mute: video without sound. */
  mode: 'auto' | 'audio' | 'mute';
  quality: 'max' | '2160' | '1440' | '1080' | '720' | '480' | '360' | '240' | '144';
  /** Preferred YouTube video codec. */
  codec: 'h264' | 'av1' | 'vp9';
  container: 'auto' | 'mp4' | 'webm' | 'mkv';
  /** Allow H.265/HEVC (TikTok and others): better quality, but plays in fewer places. */
  h265: boolean;
  /** Turn looping Twitter/X videos into real GIFs. */
  gif: boolean;
  audioFormat: 'best' | 'mp3' | 'ogg' | 'wav' | 'opus';
  audioBitrate: '320' | '256' | '128' | '96' | '64' | '8';
  /** YouTube: pick the highest-bitrate audio in audio mode. */
  betterAudio: boolean;
  /** YouTube dubbed audio track language ('' keeps the original). */
  dubLang: string;
  /** TikTok audio mode: the original sound, without the poster's changes. */
  tiktokFullAudio: boolean;
  /** Subtitle language to embed ('' for none). */
  subtitles: string;
  /** Add title and artist to the file. */
  metadata: boolean;
  filenames: 'classic' | 'basic' | 'pretty' | 'nerdy';
  /** auto: Telegram video when it fits, else links; file: send as a file; link: links only. */
  sendAs: 'auto' | 'file' | 'link';
}

export type PrefKey = keyof Prefs;

const QUALITIES = ['max', '2160', '1440', '1080', '720', '480', '360', '240', '144'] as const;
const LANGS = ['', 'en', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'ar', 'hi', 'ja', 'ko', 'zh', 'sw', 'tr', 'id'];

/** Each setting: its label and the values it can take, in menu order. */
export const PREF_SPECS: { [K in PrefKey]: { label: string; section: 'Video' | 'Audio' | 'File'; values: readonly Prefs[K][] } } = {
  mode: { label: 'Mode', section: 'Video', values: ['auto', 'audio', 'mute'] },
  quality: { label: 'Quality', section: 'Video', values: QUALITIES },
  codec: { label: 'YouTube codec', section: 'Video', values: ['h264', 'av1', 'vp9'] },
  container: { label: 'YouTube container', section: 'Video', values: ['auto', 'mp4', 'webm', 'mkv'] },
  h265: { label: 'Allow H.265', section: 'Video', values: [false, true] },
  gif: { label: 'Twitter GIFs', section: 'Video', values: [true, false] },
  audioFormat: { label: 'Audio format', section: 'Audio', values: ['best', 'mp3', 'ogg', 'wav', 'opus'] },
  audioBitrate: { label: 'Bitrate', section: 'Audio', values: ['320', '256', '128', '96', '64', '8'] },
  betterAudio: { label: 'Better YouTube audio', section: 'Audio', values: [false, true] },
  dubLang: { label: 'Dub language', section: 'Audio', values: LANGS },
  tiktokFullAudio: { label: 'TikTok original sound', section: 'Audio', values: [false, true] },
  subtitles: { label: 'Subtitles', section: 'File', values: LANGS },
  metadata: { label: 'File metadata', section: 'File', values: [true, false] },
  filenames: { label: 'File names', section: 'File', values: ['classic', 'basic', 'pretty', 'nerdy'] },
  sendAs: { label: 'Send as', section: 'File', values: ['auto', 'file', 'link'] },
};

export const PREF_KEYS = Object.keys(PREF_SPECS) as PrefKey[];

/** Settings that change the downloaded file (so a cached copy with other settings can't be reused). */
/** The settings that change the file itself, for each mode. Others (names, send as) don't. */
const FILE_KEYS: Record<Prefs['mode'], PrefKey[]> = {
  auto: ['mode', 'quality', 'codec', 'container', 'h265', 'gif', 'dubLang', 'subtitles', 'metadata'],
  mute: ['mode', 'quality', 'codec', 'container', 'h265', 'metadata'],
  audio: ['mode', 'audioFormat', 'audioBitrate', 'betterAudio', 'dubLang', 'tiktokFullAudio', 'metadata'],
};

export function defaultPrefs(env: Env): Prefs {
  const q = String(env.VIDEO_QUALITY || '1080');
  return {
    mode: 'auto',
    quality: (QUALITIES as readonly string[]).includes(q) ? (q as Prefs['quality']) : '1080',
    codec: 'h264',
    container: 'auto',
    h265: false,
    gif: true,
    audioFormat: 'mp3',
    audioBitrate: '128',
    betterAudio: false,
    dubLang: '',
    tiktokFullAudio: false,
    subtitles: '',
    metadata: true,
    filenames: 'basic',
    sendAs: 'auto',
  };
}

/** Keeps only known settings with allowed values; anything else falls back to the default. */
export function cleanPrefs(raw: unknown, env: Env): Prefs {
  const out = defaultPrefs(env);
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  for (const key of PREF_KEYS) {
    const allowed = PREF_SPECS[key].values as readonly unknown[];
    if (allowed.includes(r[key])) (out as unknown as Record<string, unknown>)[key] = r[key];
  }
  return out;
}

export function valueLabel(key: PrefKey, value: unknown): string {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (key === 'quality') return value === 'max' ? 'best' : `${value}p`;
  if (key === 'audioBitrate') return `${value} kb/s`;
  if (key === 'dubLang') return value ? String(value) : 'original';
  if (key === 'subtitles') return value ? String(value) : 'none';
  return String(value);
}

/** Short key for the settings that shape the file; saved with each file to tell copies apart. */
export async function variantOf(p: Prefs): Promise<string> {
  const parts = FILE_KEYS[p.mode].map((k) => `${k}=${p[k]}`).join('&');
  return (await sha256Hex(parts)).slice(0, 12);
}

// ---- storage (D1 `settings` table, migration 0003) -------------------------------------

/** Settings for a chat. A channel without its own falls back to the owner's private chat. */
export async function loadPrefs(env: Env, chatId: number): Promise<Prefs> {
  const owner = String(env.ALLOWED_USER_ID || '').split(',')[0]?.trim();
  const ids = [chatId, ...(owner && owner !== String(chatId) ? [Number(owner)] : [])];
  for (const id of ids) {
    const row = await env.DB.prepare('SELECT prefs FROM settings WHERE chat_id = ?').bind(id).first<{ prefs: string }>();
    if (row) {
      try {
        return cleanPrefs(JSON.parse(row.prefs), env);
      } catch {
        break;
      }
    }
  }
  return defaultPrefs(env);
}

export async function savePrefs(env: Env, chatId: number, prefs: Prefs): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (chat_id, prefs, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`
  )
    .bind(chatId, JSON.stringify(prefs), new Date().toISOString())
    .run();
}

// ---- what other services need -------------------------------------------------------

/** The request body fields cobalt 11 understands (its /  API), from these settings. */
export function cobaltOptions(p: Prefs): Record<string, unknown> {
  return {
    videoQuality: p.quality,
    downloadMode: p.mode,
    youtubeVideoCodec: p.codec,
    youtubeVideoContainer: p.container,
    allowH265: p.h265,
    convertGif: p.gif,
    audioFormat: p.audioFormat,
    audioBitrate: p.audioBitrate,
    youtubeBetterAudio: p.betterAudio,
    tiktokFullAudio: p.tiktokFullAudio,
    disableMetadata: !p.metadata,
    filenameStyle: p.filenames,
    ...(p.dubLang ? { youtubeDubLang: p.dubLang } : {}),
    ...(p.subtitles ? { subtitleLang: p.subtitles } : {}),
  };
}

/** What the yt-dlp service (../extractor) needs from these settings. */
export function ytdlpOptions(p: Prefs): Record<string, unknown> {
  return {
    mode: p.mode,
    quality: p.quality,
    codec: p.codec,
    container: p.container,
    h265: p.h265,
    gif: p.gif,
    audioFormat: p.audioFormat,
    audioBitrate: p.audioBitrate,
    betterAudio: p.betterAudio,
    dubLang: p.dubLang,
    tiktokFullAudio: p.tiktokFullAudio,
    subtitles: p.subtitles,
    metadata: p.metadata,
  };
}

// ---- file names, as cobalt's filename styles ----------------------------------------

export interface NameParts {
  title?: string | null;
  author?: string | null;
  service: string;
  id?: string | null;
  height?: number | null;
  width?: number | null;
  codec?: string | null;
  ext: string;
  audio: boolean;
}

const clean = (s: string) =>
  s
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

export function fileName(style: Prefs['filenames'], n: NameParts): string {
  const title = clean(n.title || n.id || 'video');
  const author = n.author ? clean(n.author) : '';
  const head = author ? `${title} - ${author}` : title;
  const id = n.id ? clean(n.id) : '';
  const codec = (n.codec || '').split('.')[0];
  if (style === 'classic') {
    const base = [n.service, id].filter(Boolean).join('_');
    if (n.audio) return `${base}_audio.${n.ext}`;
    const dims = n.width && n.height ? `_${n.width}x${n.height}` : '';
    return `${base}${dims}${codec ? `_${codec}` : ''}.${n.ext}`;
  }
  const bits: string[] = [];
  if (!n.audio) {
    if (n.height) bits.push(`${n.height}p`);
    if (codec) bits.push(codec);
  }
  if (style === 'pretty' || style === 'nerdy') bits.push(n.service);
  if (style === 'nerdy' && id) bits.push(id);
  return `${head}${bits.length ? ` (${bits.join(', ')})` : ''}.${n.ext}`;
}

/** Content-Disposition with a plain-ASCII fallback and the full UTF-8 name. */
export function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
