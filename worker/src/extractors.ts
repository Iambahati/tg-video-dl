// Turns a post URL into downloadable media. A Worker can't run yt-dlp itself, so this calls:
//   container  the yt-dlp service (../extractor) on Cloudflare Containers, bound as YTDLP_CONTAINER
//   cobalt     a cobalt instance you host (COBALT_API_URL), only with the switch COBALT = "on"
//   ytdlp      the same yt-dlp service on your machines: Tailscale computers and/or YTDLP_API_URL (nodes.ts)
// EXTRACTORS sets the order they are tried in, e.g. "ytdlp,cobalt". Tailscale machines are only
// used with the ffmpeg switch on (FFMPEG = "on") and a Tailscale key set.

import { containerKey } from './container.ts';
import { checkNode, listNodes, nodeUrl, poolConfigured, shuffle, staticNodes, tailscaleSkipNote, type YtdlpNode } from './nodes.ts';
import { cobaltOptions, ytdlpOptions, type Prefs } from './prefs.ts';
import type { Env, Link, MediaItem, MediaKind } from './types.ts';

export class UserFacingError extends Error {
  userMessage: string;
  retryable: boolean;
  /** Another extractor won't do better (private, deleted, unsupported). */
  final = false;

  constructor(message: string, { retryable = false }: { retryable?: boolean } = {}) {
    super(message);
    this.userMessage = message;
    this.retryable = retryable;
  }
}

/** The only machine available is a free host that is asleep; try again once it has woken. */
export class WakingUpError extends UserFacingError {
  machine: string;
  constructor(machine: string) {
    super(`The download machine ${machine} is waking up, which takes about a minute.`, { retryable: true });
    this.machine = machine;
  }
}

export interface ResolveOptions {
  /**
   * When the only machine is asleep, throw WakingUpError at once (the queue retries the job
   * a little later) instead of holding the job open while it wakes.
   */
  deferWake?: boolean;
  /** The chat's download settings; without them the services use their own defaults. */
  prefs?: Prefs;
}

const COBALT_ERRORS: Record<string, string> = {
  'error.api.link.invalid': "That link doesn't look like a post I can download.",
  'error.api.link.unsupported': "That link isn't supported yet.",
  'error.api.service.unsupported': "That site isn't supported.",
  'error.api.content.post.private': 'That post is private, so it can\'t be downloaded.',
  'error.api.content.post.unavailable': 'That post is unavailable (deleted, region-locked or private).',
  'error.api.content.post.age': 'That post is age-restricted and needs a logged-in session.',
  'error.api.content.video.unavailable': 'That video is unavailable.',
  'error.api.content.too_long': 'That video is longer than the extractor allows.',
  'error.api.fetch.empty': 'The post had no downloadable media.',
  'error.api.fetch.fail': 'The platform refused the request. Try again in a minute.',
  'error.api.fetch.critical': 'The extractor hit an error talking to the platform.',
  'error.api.fetch.rate': 'The platform is rate-limiting the extractor. Try again later.',
  'error.api.rate_exceeded': 'The extractor is rate-limiting us. Try again in a minute.',
  'error.api.auth.key.missing': 'The extractor needs an API key (set COBALT_API_KEY).',
  'error.api.auth.key.invalid': 'The extractor rejected the API key (check COBALT_API_KEY).',
  'error.api.auth.key.not_found': 'The extractor rejected the API key (check COBALT_API_KEY).',
};

export async function resolveMedia(link: Link, env: Env, opts: ResolveOptions = {}): Promise<{ items: MediaItem[]; via: string }> {
  if (link.direct) {
    const name = new URL(link.url).pathname.split('/').pop();
    return { items: [{ url: link.url, filename: name, type: guessType(name) || 'video' }], via: 'direct' };
  }
  const order = (env.EXTRACTORS || 'ytdlp,cobalt')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  let lastErr: unknown;
  let waking: WakingUpError | undefined;
  for (const name of order) {
    if (!isExtractor(name)) continue;
    const fn = EXTRACTORS[name];
    if (!isConfigured(name, env)) continue;
    try {
      const items = await fn(link, env, opts);
      if (items.length) return { items, via: name };
      lastErr = new UserFacingError('The post had no downloadable media.');
    } catch (err) {
      lastErr = err;
      if (err instanceof WakingUpError) waking = err;
      // A private/unsupported post won't work with another extractor either; stop early.
      if (err instanceof UserFacingError && !err.retryable && err.final) break;
    }
  }
  // Nothing else worked, but the yt-dlp machine will be awake soon: wait for it.
  if (waking) throw waking;
  const note = tailscaleSkipNote(env);
  if (!lastErr) {
    throw new UserFacingError(
      note ||
        'No extractor is configured. Set YTDLP_API_URL, or turn on FFMPEG with the Tailscale secrets, or turn on COBALT with COBALT_API_URL, or deploy with the yt-dlp container.'
    );
  }
  // Say why your own machines weren't tried, unless the post itself is the problem.
  if (note && lastErr instanceof UserFacingError && !lastErr.final) lastErr.userMessage += `\n\n${note}`;
  throw lastErr;
}

function isConfigured(name: ExtractorName, env: Env): boolean {
  if (name === 'container') return !!env.YTDLP_CONTAINER;
  if (name === 'cobalt') return cobaltOn(env) && !!env.COBALT_API_URL;
  if (name === 'ytdlp') return poolConfigured(env);
  return false;
}

type ExtractorName = 'container' | 'cobalt' | 'ytdlp';
const EXTRACTORS: Record<ExtractorName, (link: Link, env: Env, opts: ResolveOptions) => Promise<MediaItem[]>> = {
  container: viaContainer,
  cobalt: viaCobalt,
  ytdlp: viaYtdlp,
};
const isExtractor = (name: string): name is ExtractorName => name in EXTRACTORS;

/** The cobalt switch (COBALT = "on"): cobalt is an optional backup, off unless you turn it on. */
export function cobaltOn(env: Env): boolean {
  return ['1', 'on', 'true', 'yes'].includes((env.COBALT || '').trim().toLowerCase());
}

interface CobaltResponse {
  status: string;
  url?: string;
  filename?: string;
  picker?: { type: string; url: string }[];
  error?: { code?: string };
  text?: string;
}

async function viaCobalt(link: Link, env: Env, opts: ResolveOptions): Promise<MediaItem[]> {
  if (!env.COBALT_API_URL) return [];
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (env.COBALT_API_KEY) headers.Authorization = `Api-Key ${env.COBALT_API_KEY}`;
  let res: Response;
  try {
    res = await fetch(env.COBALT_API_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: link.url,
        ...(opts.prefs ? cobaltOptions(opts.prefs) : { videoQuality: env.VIDEO_QUALITY || '1080', filenameStyle: 'basic', downloadMode: 'auto' }),
      }),
    });
  } catch {
    throw new UserFacingError("Couldn't reach the cobalt extractor.", { retryable: true });
  }
  let data: CobaltResponse;
  try {
    data = await res.json();
  } catch {
    throw new UserFacingError(`The cobalt extractor returned an unexpected response (HTTP ${res.status}).`, {
      retryable: true,
    });
  }
  switch (data.status) {
    case 'tunnel':
    case 'redirect':
    case 'stream': // older cobalt versions
      // cobalt already names the file in the chosen filename style.
      return [{ url: data.url, filename: data.filename, named: true, type: guessType(data.filename) || 'video' }];
    case 'picker':
      return (data.picker || []).map((p): MediaItem => ({ url: p.url, type: p.type === 'photo' ? 'photo' : 'video' }));
    case 'error': {
      const code = data.error?.code || data.text || 'unknown';
      const msg = COBALT_ERRORS[code] || `The extractor couldn't get that post (${code}).`;
      const err = new UserFacingError(msg, { retryable: /fetch\.(fail|rate)|rate_exceeded/.test(code) });
      err.final = /content\.post|link\.(invalid|unsupported)|service\.unsupported/.test(code);
      throw err;
    }
    default:
      // "local-processing" (v11+) needs the client to merge streams with ffmpeg, which a Worker can't do.
      throw new UserFacingError(
        `The extractor returned "${data.status}", which needs local processing. The yt-dlp fallback can handle it.`
      );
  }
}

/** The request body for the yt-dlp service: the link plus the chat's settings. */
function ytdlpBody(link: Link, env: Env, opts: ResolveOptions): string {
  const maxHeight = Number(opts.prefs?.quality === 'max' ? 4320 : opts.prefs?.quality || env.VIDEO_QUALITY) || 1080;
  return JSON.stringify({ url: link.url, maxHeight, ...(opts.prefs ? { options: ytdlpOptions(opts.prefs) } : {}) });
}

async function viaContainer(link: Link, env: Env, opts: ResolveOptions): Promise<MediaItem[]> {
  if (!env.YTDLP_CONTAINER) return [];
  // One instance is plenty for personal use; it handles several downloads at once.
  const stub = env.YTDLP_CONTAINER.getByName('instance-0');
  const apiKey = await containerKey(env);
  let res: Response;
  try {
    res = await stub.fetch('http://container/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: ytdlpBody(link, env, opts),
    });
  } catch (e) {
    console.error('container call failed', e instanceof Error ? e.message : e);
    throw new UserFacingError("Couldn't reach the yt-dlp container. Try again in a minute.", { retryable: true });
  }
  return ytdlpResult(res, 'the yt-dlp container');
}

// The yt-dlp service (../extractor) on your machines: Tailscale computers that are online and
// static addresses like a Render service. Each link goes to a random machine that passes its
// requirements check; if the download fails there for a reason another machine could fix
// (network, crash, out of disk), the next machine is tried.
async function viaYtdlp(link: Link, env: Env, opts: ResolveOptions): Promise<MediaItem[]> {
  let nodes: YtdlpNode[];
  try {
    nodes = await listNodes(env);
  } catch (e) {
    console.error('tailscale lookup failed', e instanceof Error ? e.message : e);
    nodes = staticNodes(env);
  }
  if (!nodes.length) return [];

  const checks = await Promise.all(nodes.map((n) => checkNode(n, env)));
  const ready = shuffle(checks.filter((c) => c.ok).map((c) => c.node));
  // Free hosts sleep when idle; wake one only if no machine is ready now.
  const sleeping = shuffle(checks.filter((c) => !c.ok && c.node.source === 'static').map((c) => c.node));

  let lastErr: unknown;
  for (const node of ready) {
    try {
      return await downloadOn(node, link, env, opts);
    } catch (err) {
      lastErr = err;
      if (!(err instanceof UserFacingError) || !err.retryable || err.final) throw err;
    }
  }
  // The /health check above already asked the sleeping machines to wake. With a queue, let
  // the job come back in a minute rather than wait here.
  if (sleeping.length && opts.deferWake) throw new WakingUpError(sleeping[0].name);
  for (const node of sleeping) {
    try {
      await wakeYtdlp(node, env);
      return await downloadOn(node, link, env, opts);
    } catch (err) {
      lastErr = err;
      if (!(err instanceof UserFacingError) || !err.retryable || err.final) throw err;
    }
  }
  if (lastErr) throw lastErr;
  const why = checks.map((c) => (c.ok ? '' : `${c.node.name}: ${c.reason}`)).filter(Boolean);
  throw new UserFacingError(`No yt-dlp machine is online right now${why.length ? ` (${why.join('; ')})` : ''}.`, {
    retryable: true,
  });
}

async function downloadOn(node: YtdlpNode, link: Link, env: Env, opts: ResolveOptions): Promise<MediaItem[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.YTDLP_API_KEY) headers.Authorization = `Bearer ${env.YTDLP_API_KEY}`;
  let res: Response;
  try {
    res = await fetch(nodeUrl(node, 'download'), {
      method: 'POST',
      headers,
      body: ytdlpBody(link, env, opts),
    });
  } catch {
    throw new UserFacingError(`Couldn't reach the yt-dlp machine ${node.name}.`, { retryable: true });
  }
  const items = await ytdlpResult(res, `the yt-dlp machine ${node.name}`);
  return items.map((i) => ({ ...i, node: res.headers.get('x-node') || node.name }));
}

// Free hosts (Render, Koyeb) put an idle service to sleep and take up to a minute to wake it,
// showing a placeholder page meanwhile. Ask /health until the real service answers.
async function wakeYtdlp(node: YtdlpNode, env: Env, waitMs = 90000): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const check = await checkNode(node, env, 10000);
    if (check.ok) return;
    if (Date.now() >= deadline) {
      throw new UserFacingError(`The yt-dlp machine ${node.name} isn't answering (${check.reason}).`, { retryable: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

async function ytdlpResult(res: Response, who: string): Promise<MediaItem[]> {
  if (res.ok && (res.headers.get('content-type') || '').startsWith('text/html')) {
    await res.body?.cancel();
    throw new UserFacingError(`${who[0].toUpperCase()}${who.slice(1)} is still starting up. Try again in a minute.`, { retryable: true });
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { error?: string }).error || '';
    } catch {}
    const err = new UserFacingError(
      `${who[0].toUpperCase()}${who.slice(1)} couldn't get that post${detail ? `: ${detail}` : ` (HTTP ${res.status})`}.`,
      { retryable: res.status >= 500 }
    );
    err.final = /private|unavailable|removed|not exist/i.test(detail);
    throw err;
  }
  const h = (name: string): string | null => {
    const v = res.headers.get(name);
    if (!v) return null;
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };
  const filename = h('x-filename') || undefined;
  const meta = {
    title: h('x-title'),
    uploader: h('x-uploader'),
    duration: Number(h('x-duration')) || null,
    width: Number(h('x-width')) || null,
    height: Number(h('x-height')) || null,
    uploadDate: h('x-upload-date'),
    id: h('x-id'),
    service: h('x-extractor'),
    vcodec: h('x-vcodec'),
  };
  return [{ response: res, filename, meta, type: guessType(filename, res.headers.get('content-type')) || 'video' }];
}

export function guessType(filename: string | null | undefined, contentType?: string | null): MediaKind | null {
  const ct = (contentType || '').toLowerCase();
  if (ct.startsWith('image/gif')) return 'animation';
  if (ct.startsWith('image/')) return 'photo';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.startsWith('video/')) return 'video';
  const ext = (filename || '').split('.').pop()?.toLowerCase() ?? '';
  if (['jpg', 'jpeg', 'png', 'webp', 'heic'].includes(ext)) return 'photo';
  if (['mp4', 'mov', 'webm', 'mkv', 'm4v'].includes(ext)) return 'video';
  if (ext === 'gif') return 'animation';
  if (['mp3', 'm4a', 'opus', 'ogg', 'wav'].includes(ext)) return 'audio';
  return null;
}
