import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe, poolConfigured, staticNodes, tailscaleNodes, tailscaleSkipNote } from '../src/nodes.ts';
import type { Env } from '../src/types.ts';

const env = (extra: Partial<Env>) => ({ TELEGRAM_BOT_TOKEN: 't', ...extra }) as Env;

test('tailscale machines are picked by tag, or by hostname when TAILSCALE_HOSTS is set', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/devices')) {
      return Response.json({
        devices: [
          { name: 'laptop.tail1.ts.net.', hostname: 'laptop', tags: ['tag:ytdlp'], connectedToControl: true },
          { name: 'phone.tail1.ts.net', hostname: 'phone', tags: ['tag:ytdlp'], connectedToControl: false },
          { name: 'tv.tail1.ts.net', hostname: 'TV', tags: [] },
        ],
      });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  try {
    const byTag = await tailscaleNodes(env({ FFMPEG: 'on', TAILSCALE_API_KEY: 'k' }));
    assert.deepEqual(
      byTag.map((n) => [n.name, n.url, n.online]),
      [
        ['laptop', 'https://laptop.tail1.ts.net', true],
        ['phone', 'https://phone.tail1.ts.net', false],
      ]
    );
    const byHost = await tailscaleNodes(env({ FFMPEG: 'on', TAILSCALE_API_KEY: 'k', TAILSCALE_HOSTS: 'tv' }));
    assert.deepEqual(byHost.map((n) => [n.name, n.online]), [['TV', true]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('static machines come from a comma-separated YTDLP_API_URL', () => {
  const nodes = staticNodes(env({ YTDLP_API_URL: 'https://ytdlp.onrender.com, https://home.example.com/ytdlp/' }));
  assert.deepEqual(nodes.map((n) => n.name), ['ytdlp.onrender.com', 'home.example.com']);
});

test('describe shows what a machine has, or why it is not ready', () => {
  const node = { name: 'laptop', url: 'https://x', source: 'tailscale' as const, online: true };
  assert.equal(
    describe({ node, ok: true, health: { ok: true, yt_dlp: '2026.12.01', ffmpeg: '7.1', js_runtime: null, free_mb: 2048, warnings: ['no JavaScript runtime'] } }),
    '✅ laptop: yt-dlp 2026.12.01, ffmpeg, 2.0 GB free ⚠️ no JavaScript runtime'
  );
  assert.equal(describe({ node, ok: false, reason: 'missing ffmpeg' }), '❌ laptop: missing ffmpeg');
});

test('the ffmpeg switch decides whether Tailscale machines are used', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return Response.json({ devices: [] });
  }) as typeof fetch;
  try {
    assert.deepEqual(await tailscaleNodes(env({ TAILSCALE_API_KEY: 'k' })), []);
    assert.deepEqual(await tailscaleNodes(env({ FFMPEG: 'off', TAILSCALE_API_KEY: 'k' })), []);
    assert.equal(calls, 0, 'switch off: Tailscale is never asked');
    assert.equal(poolConfigured(env({ TAILSCALE_API_KEY: 'k' })), false);
    assert.equal(poolConfigured(env({ FFMPEG: 'on', TAILSCALE_API_KEY: 'k' })), true);
    assert.equal(poolConfigured(env({ FFMPEG: 'on' })), false, 'switch on, no key: skipped');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('with ffmpeg on but no Tailscale key, there is a note saying the machines were skipped', () => {
  assert.match(tailscaleSkipNote(env({ FFMPEG: 'on' })) || '', /no Tailscale key is set/);
  assert.equal(tailscaleSkipNote(env({ FFMPEG: 'on', TAILSCALE_OAUTH_CLIENT_ID: 'i', TAILSCALE_OAUTH_CLIENT_SECRET: 's' })), null);
  assert.equal(tailscaleSkipNote(env({})), null, 'switch off: nothing to say');
});
