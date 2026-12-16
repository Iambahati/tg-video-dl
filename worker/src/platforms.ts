// Link detection and normalisation for the supported platforms.

import type { Link, TgMessage } from './types.ts';

interface Platform {
  name: string;
  label: string;
  hosts: string[];
  id: (u: URL) => string | undefined;
}

const PLATFORMS: Platform[] = [
  {
    name: 'twitter',
    label: 'X / Twitter',
    hosts: ['twitter.com', 'x.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'],
    // twitter.com/<user>/status/<id> (also /i/status/<id>)
    id: (u) => u.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1],
  },
  {
    name: 'instagram',
    label: 'Instagram',
    hosts: ['instagram.com', 'instagr.am', 'ddinstagram.com'],
    // /p/<code>, /reel/<code>, /reels/<code>, /tv/<code>, /<user>/reel/<code>
    id: (u) => u.pathname.match(/\/(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/)?.[1],
  },
  {
    name: 'tiktok',
    label: 'TikTok',
    hosts: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'm.tiktok.com'],
    // /@user/video/<id>, /@user/photo/<id>, short links vm.tiktok.com/<code>
    id: (u) =>
      u.pathname.match(/\/(?:video|photo)\/(\d+)/)?.[1] ||
      (/^(vm|vt)\./.test(u.hostname) ? u.pathname.replace(/\//g, '') || undefined : undefined),
  },
  {
    name: 'youtube',
    label: 'YouTube',
    hosts: ['youtube.com', 'youtu.be', 'm.youtube.com', 'music.youtube.com'],
    id: (u) =>
      u.searchParams.get('v') ||
      u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,})/)?.[1] ||
      (u.hostname.endsWith('youtu.be') ? u.pathname.slice(1) || undefined : undefined),
  },
];

// Direct media links (no extractor needed), e.g. a video.twimg.com CDN URL.
const DIRECT_HOSTS: Record<string, string> = { 'video.twimg.com': 'twitter', 'pbs.twimg.com': 'twitter' };

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function hostMatches(hostname: string, hosts: string[]): boolean {
  const h = hostname.toLowerCase().replace(/^(www|mobile|m)\./, '');
  return hosts.some((d) => h === d || h.endsWith('.' + d));
}

/** Returns platform info for a URL string, or null if unsupported. */
export function detectPlatform(raw: string): Link | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const direct = DIRECT_HOSTS[u.hostname.toLowerCase()];
  if (direct) {
    const label = PLATFORMS.find((p) => p.name === direct)?.label ?? direct;
    const clean = new URL(u.toString());
    clean.hash = '';
    return { platform: direct, label, postId: null, url: clean.toString(), direct: true };
  }
  for (const p of PLATFORMS) {
    if (hostMatches(u.hostname, p.hosts)) {
      return { platform: p.name, label: p.label, postId: p.id(u) || null, url: normalizeUrl(u, p.name) };
    }
  }
  return null;
}

/** Canonical form used for de-duplication (tracking params stripped, mirror hosts mapped back). */
export function normalizeUrl(u: URL | string, platform: string): string {
  const url = new URL(u.toString());
  url.protocol = 'https:';
  url.hash = '';
  let host = url.hostname.toLowerCase();
  if (platform === 'twitter') host = 'x.com';
  else if (platform === 'instagram') host = 'www.instagram.com';
  else if (platform === 'tiktok') host = host.replace(/^(www|m)\./, 'www.');
  if (platform === 'tiktok' && host === 'tiktok.com') host = 'www.tiktok.com';
  url.hostname = host;
  // Query strings are tracking noise for these platforms, except YouTube's ?v=<id>.
  const v = platform === 'youtube' ? url.searchParams.get('v') : null;
  url.search = '';
  if (v) url.searchParams.set('v', v);
  if (platform === 'youtube' && url.hostname === 'm.youtube.com') url.hostname = 'www.youtube.com';
  if (platform === 'youtube' && url.hostname === 'youtube.com') url.hostname = 'www.youtube.com';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

/**
 * Finds supported links in a Telegram message (text/caption plus url entities).
 * Returns de-duplicated detectPlatform() results, in order.
 */
export function extractLinks(message: TgMessage): Link[] {
  const text = message.text || message.caption || '';
  const candidates = [...text.matchAll(URL_RE)].map((m) => m[0].replace(/[),.!?\]]+$/, ''));
  const entities = message.entities || message.caption_entities || [];
  for (const e of entities) {
    if (e.type === 'text_link' && e.url) candidates.push(e.url);
    // "url" entities without a scheme, e.g. a bare "x.com/user/status/1"
    if (e.type === 'url') {
      const s = sliceUtf16(text, e.offset, e.length);
      if (!/^https?:\/\//i.test(s)) candidates.push('https://' + s);
    }
  }
  const seen = new Set<string>();
  const out: Link[] = [];
  for (const c of candidates) {
    const d = detectPlatform(c);
    if (d && !seen.has(d.url)) {
      seen.add(d.url);
      out.push(d);
    }
  }
  return out;
}

// Telegram entity offsets are in UTF-16 code units, which is also how JS strings index.
function sliceUtf16(text: string, offset: number, length: number): string {
  return text.slice(offset, offset + length);
}

export const PLATFORM_LABELS: Record<string, string> = Object.fromEntries(PLATFORMS.map((p) => [p.name, p.label]));
