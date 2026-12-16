// Shared types: the Worker's bindings and secrets, queue jobs, D1 rows and the parts of
// Telegram's Bot API this bot reads.

import type { Prefs } from './prefs.ts';

import type { YtdlpContainer } from './container.ts';

export interface Env {
  // Bindings (wrangler.toml)
  BUCKET: R2Bucket;
  DB: D1Database;
  JOBS?: Queue<Job>;
  /** Only with containers (npm run deploy:containers). */
  YTDLP_CONTAINER?: DurableObjectNamespace<YtdlpContainer>;

  // Vars (wrangler.toml [vars])
  EXTRACTORS?: string;
  CONTAINER_INSTANCE?: string;
  VIDEO_QUALITY?: string;
  MAX_FILESIZE_MB?: string;
  LINK_TTL_DAYS?: string;
  MAX_ITEMS_PER_POST?: string;
  ALLOWED_CHAT_IDS?: string;
  /** Queue retries while a sleeping yt-dlp machine wakes, and the seconds between them. */
  WAKE_RETRIES?: string;
  WAKE_RETRY_SECONDS?: string;
  /** Where machine alerts go; defaults to the first ALLOWED_CHAT_IDS entry, then ALLOWED_USER_ID. */
  ALERT_CHAT_ID?: string;
  /** R2 space to plan for, in GB (default 10, the free allowance); you're warned at 80%. */
  STORAGE_LIMIT_GB?: string;
  /** Delete saved files older than this many days (daily, at 03:00 UTC). Empty: keep everything. */
  KEEP_DAYS?: string;
  /** "off" stops the Monday summary. */
  WEEKLY_SUMMARY?: string;
  /** "on" adds your Tailscale yt-dlp machines (with ffmpeg) to the download pool. */
  FFMPEG?: string;
  /** "on" lets the bot fall back to your cobalt instance (COBALT_API_URL) when yt-dlp can't. */
  COBALT?: string;
  /** Tailscale machines to use: by tag (default tag:ytdlp) or by hostname list. */
  TAILSCALE_TAG?: string;
  TAILSCALE_HOSTS?: string;
  /** How to reach a machine; {name} is its MagicDNS name. Default https://{name} (Tailscale Funnel). */
  TAILSCALE_NODE_URL?: string;

  // Secrets
  TELEGRAM_BOT_TOKEN: string;
  ALLOWED_USER_ID?: string;
  /** Comma-separated static yt-dlp services, e.g. a Render service. */
  YTDLP_API_URL?: string;
  YTDLP_API_KEY?: string;
  YTDLP_COOKIES?: string;
  TAILSCALE_OAUTH_CLIENT_ID?: string;
  TAILSCALE_OAUTH_CLIENT_SECRET?: string;
  TAILSCALE_API_KEY?: string;
  /** Tests point this at a mock Tailscale API. */
  TAILSCALE_API_BASE?: string;
  COBALT_API_URL?: string;
  COBALT_API_KEY?: string;
  WEBHOOK_SECRET?: string;
  LINK_SECRET?: string;
  PUBLIC_BASE_URL?: string;
  /** Tests point this at a mock Telegram API. */
  TELEGRAM_API_BASE?: string;
}

export interface Link {
  platform: string;
  label: string;
  postId: string | null;
  url: string;
  direct?: boolean;
}

export interface Job {
  chatId: number;
  userId: number | null;
  replyTo: number;
  statusId: number | null;
  link: Link;
  sourceUrl: string;
  baseUrl: string;
  /** The chat's settings when the link was sent (src/prefs.ts); older jobs have none. */
  prefs?: Prefs;
  /** Tells this job apart from others for the same link (src/inflight.ts). */
  id?: string;
}

export type MediaKind = 'video' | 'photo' | 'audio' | 'animation' | 'document';

export interface MediaMeta {
  title?: string | null;
  uploader?: string | null;
  duration?: number | null;
  width?: number | null;
  height?: number | null;
  uploadDate?: string | null;
  /** For file names: the post's ID, the site and the video codec. */
  id?: string | null;
  service?: string | null;
  vcodec?: string | null;
}

/** One file to save: either a URL to fetch or a response that is already streaming. */
export interface MediaItem {
  url?: string;
  response?: Response;
  filename?: string;
  /** filename is already in the chat's filename style (cobalt names its files itself). */
  named?: boolean;
  type: MediaKind;
  meta?: MediaMeta;
  /** The yt-dlp machine that downloaded it. */
  node?: string;
}

/** A row of the D1 `videos` table (migrations/0001_videos.sql). */
export interface VideoRow {
  id?: number;
  telegram_user_id?: number | null;
  chat_id?: number | null;
  source_url?: string | null;
  normalized_url?: string | null;
  platform?: string | null;
  title?: string | null;
  uploader?: string | null;
  duration_seconds?: number | null;
  filesize_bytes?: number | null;
  resolution?: string | null;
  upload_date?: string | null;
  telegram_file_id?: string | null;
  r2_key?: string | null;
  content_type?: string | null;
  media_index?: number;
  /** deleted: removed from R2 by the Delete button or the age cleanup (migrations/0004). */
  status: 'success' | 'failed' | 'deleted';
  error_message?: string | null;
  /** Which yt-dlp machine downloaded it (migrations/0002_nodes.sql). */
  node?: string | null;
  /** Which settings made this file (prefs.ts variantOf; migrations/0003_settings.sql). */
  variant?: string | null;
  /** How the file was sent to Telegram (video, audio, document…), for inline sharing. */
  telegram_kind?: string | null;
  deleted_at?: string | null;
  created_at?: string;
}

/** A row of the D1 `nodes` table: the last known state of each yt-dlp machine. */
export interface NodeRow {
  name: string;
  url: string;
  status: 'up' | 'down';
  detail: string | null;
  fail_count: number;
  last_ok_at: string | null;
  changed_at: string;
  checked_at: string;
}

/** A saved row: has an R2 object. */
export type SavedRow = VideoRow & { r2_key: string };

// ---- Telegram Bot API (only the fields this bot uses) ----

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
}

export interface TgFile {
  file_id: string;
}

export interface TgMessage {
  message_id: number;
  date?: number;
  chat: { id: number; type: string };
  from?: { id: number };
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  video?: TgFile;
  photo?: TgFile[];
  animation?: TgFile;
  document?: TgFile;
  audio?: TgFile;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  channel_post?: TgMessage;
  callback_query?: TgCallbackQuery;
  inline_query?: TgInlineQuery;
}

/** Someone typing @yourbot … in any chat (inline mode, turned on in BotFather). */
export interface TgInlineQuery {
  id: string;
  from: { id: number };
  query: string;
  offset: string;
}

/** A press of an inline keyboard button (the /settings menu). */
export interface TgCallbackQuery {
  id: string;
  from: { id: number };
  message?: TgMessage;
  data?: string;
}
