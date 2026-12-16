// The machines that run the yt-dlp service (../extractor).
//
// Two kinds, used together:
//   tailscale  your own computers on Tailscale, each reachable over Tailscale Funnel. The
//              Tailscale API says which ones are connected; set TAILSCALE_OAUTH_CLIENT_ID and
//              TAILSCALE_OAUTH_CLIENT_SECRET (or TAILSCALE_API_KEY). Machines are picked by
//              tag (TAILSCALE_TAG, default tag:ytdlp) or by name (TAILSCALE_HOSTS).
//   static     fixed addresses in YTDLP_API_URL (comma-separated), e.g. a Render service.
//
// Each machine's /health reports whether yt-dlp, ffmpeg and enough disk space are there, so
// a job only goes to a machine that can actually download.

import type { Env } from './types.ts';

export interface YtdlpNode {
  name: string;
  url: string;
  source: 'tailscale' | 'static';
  /** False when Tailscale says the machine isn't connected. */
  online: boolean;
}

export interface NodeHealth {
  ok: boolean;
  node?: string;
  os?: string;
  yt_dlp?: string;
  ffmpeg?: string | null;
  js_runtime?: string | null;
  free_mb?: number;
  missing?: string[];
  warnings?: string[];
}

export type NodeCheck = { node: YtdlpNode; ok: true; health: NodeHealth } | { node: YtdlpNode; ok: false; reason: string };

interface TailscaleDevice {
  name: string; // MagicDNS name, e.g. laptop.tail1234.ts.net
  hostname: string;
  tags?: string[];
  connectedToControl?: boolean;
  lastSeen?: string;
}

const HEALTH_TIMEOUT_MS = 8000;
const list = (s?: string) =>
  (s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export function tailscaleConfigured(env: Env): boolean {
  return !!(env.TAILSCALE_API_KEY || (env.TAILSCALE_OAUTH_CLIENT_ID && env.TAILSCALE_OAUTH_CLIENT_SECRET));
}

/**
 * The ffmpeg switch (FFMPEG = "on"). Cobalt does the downloads; when it can't, this lets the bot
 * fall back to your Tailscale machines, which run yt-dlp with ffmpeg. Off by default.
 */
export function ffmpegOn(env: Env): boolean {
  return ['1', 'on', 'true', 'yes'].includes((env.FFMPEG || '').trim().toLowerCase());
}

/** Tailscale machines are used only with the switch on and a Tailscale key set. */
export function tailscaleEnabled(env: Env): boolean {
  return ffmpegOn(env) && tailscaleConfigured(env);
}

/** Why your Tailscale machines aren't being used, or null when they are. */
export function tailscaleSkipNote(env: Env): string | null {
  if (!ffmpegOn(env)) return null;
  if (tailscaleConfigured(env)) return null;
  return 'ffmpeg is on, but no Tailscale key is set (TAILSCALE_OAUTH_CLIENT_ID and TAILSCALE_OAUTH_CLIENT_SECRET, or TAILSCALE_API_KEY), so your machines were skipped.';
}

export function poolConfigured(env: Env): boolean {
  return !!env.YTDLP_API_URL || tailscaleEnabled(env);
}

const apiBase = (env: Env) => env.TAILSCALE_API_BASE || 'https://api.tailscale.com';

async function tailscaleToken(env: Env): Promise<string> {
  if (env.TAILSCALE_API_KEY) return env.TAILSCALE_API_KEY;
  const res = await fetch(`${apiBase(env)}/api/v2/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.TAILSCALE_OAUTH_CLIENT_ID || '',
      client_secret: env.TAILSCALE_OAUTH_CLIENT_SECRET || '',
    }),
  });
  if (!res.ok) throw new Error(`Tailscale sign-in failed (HTTP ${res.status}); check the OAuth client.`);
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error('Tailscale sign-in returned no token.');
  return data.access_token;
}

/** Machines on your tailnet that should run downloads. Throws if the Tailscale API can't be read. */
export async function tailscaleNodes(env: Env): Promise<YtdlpNode[]> {
  if (!tailscaleEnabled(env)) return [];
  const token = await tailscaleToken(env);
  const res = await fetch(`${apiBase(env)}/api/v2/tailnet/-/devices`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Tailscale device list failed (HTTP ${res.status}).`);
  const { devices = [] } = (await res.json()) as { devices?: TailscaleDevice[] };
  const hosts = list(env.TAILSCALE_HOSTS).map((h) => h.toLowerCase());
  const tag = env.TAILSCALE_TAG || 'tag:ytdlp';
  const template = env.TAILSCALE_NODE_URL || 'https://{name}';
  return devices
    .filter((d) => (hosts.length ? hosts.includes(d.hostname.toLowerCase()) : (d.tags || []).includes(tag)))
    .map((d) => ({
      name: d.hostname,
      url: template.replace('{name}', d.name.replace(/\.$/, '')).replace('{hostname}', d.hostname),
      source: 'tailscale' as const,
      // Older API responses have no connectedToControl; /health decides then.
      online: d.connectedToControl !== false,
    }));
}

export function staticNodes(env: Env): YtdlpNode[] {
  return list(env.YTDLP_API_URL).map((url) => {
    let name = url;
    try {
      name = new URL(url).host;
    } catch {}
    return { name, url, source: 'static' as const, online: true };
  });
}

export async function listNodes(env: Env): Promise<YtdlpNode[]> {
  return [...(await tailscaleNodes(env)), ...staticNodes(env)];
}

export function nodeUrl(node: YtdlpNode, path: string): string {
  const base = node.url.endsWith('/') ? node.url : `${node.url}/`;
  return new URL(path, base).toString();
}

/** Asks a machine's /health whether it can take a download right now. */
export async function checkNode(node: YtdlpNode, env: Env, timeoutMs = HEALTH_TIMEOUT_MS): Promise<NodeCheck> {
  if (!node.online) return { node, ok: false, reason: 'not connected to Tailscale' };
  let res: Response;
  try {
    res = await fetch(nodeUrl(node, 'health'), {
      headers: { Accept: 'application/json', ...(env.YTDLP_API_KEY ? { Authorization: `Bearer ${env.YTDLP_API_KEY}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    return { node, ok: false, reason: timedOut ? 'no answer (timed out)' : 'unreachable (is Funnel on?)' };
  }
  const isJson = (res.headers.get('content-type') || '').includes('json');
  if (!isJson) {
    await res.body?.cancel();
    return { node, ok: false, reason: res.ok ? 'still starting up' : `HTTP ${res.status}` };
  }
  let health: NodeHealth;
  try {
    health = await res.json();
  } catch {
    return { node, ok: false, reason: 'unreadable health answer' };
  }
  if (res.status === 401 || res.status === 403) return { node, ok: false, reason: 'refused the key (check YTDLP_API_KEY)' };
  if (health.ok === false && health.missing?.length) return { node, ok: false, reason: `missing ${health.missing.join(', ')}` };
  if (!res.ok || !health.ok) return { node, ok: false, reason: `not ready (HTTP ${res.status})` };
  return { node, ok: true, health };
}

export function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** One line per machine, for /nodes and alerts. */
export function describe(check: NodeCheck): string {
  if (!check.ok) return `❌ ${check.node.name}: ${check.reason}`;
  const h = check.health;
  const parts = [
    h.yt_dlp ? `yt-dlp ${h.yt_dlp}` : null,
    h.ffmpeg ? 'ffmpeg' : null,
    h.js_runtime ? h.js_runtime.split(':')[0] : null,
    typeof h.free_mb === 'number' ? `${(h.free_mb / 1024).toFixed(1)} GB free` : null,
  ].filter(Boolean);
  const warn = h.warnings?.length ? ` ⚠️ ${h.warnings.join('; ')}` : '';
  return `✅ ${check.node.name}: ${parts.join(', ')}${warn}`;
}
