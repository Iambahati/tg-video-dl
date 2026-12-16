// End-to-end check against `wrangler dev` (local R2, D1 and Queues), with Telegram, cobalt,
// Tailscale and the yt-dlp machines replaced by a local mock. Run from worker/:
//   node test/e2e/run.mjs              free setup (yt-dlp service + cobalt), no Docker needed
//   node test/e2e/run.mjs --container  also runs the yt-dlp container locally (needs Docker);
//                                      yt-dlp is stubbed inside it, so no internet is needed
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { withContainers } from '../../scripts/containers.mjs';

const CONTAINER = process.argv.includes('--container');
const MOCK_PORT = 9911;
const WORKER_PORT = 8799;
const TOKEN = '123:TEST';
const USER = 555;
const MB = 1024 * 1024;

// ---- mock Telegram + cobalt + media CDN -------------------------------------------
const calls = [];
let nextId = 100;
const media = (size) => {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = i % 251;
  return b;
};
const SMALL = media(2 * MB);
const BIG = media(60 * MB);
let ytdlpAwake = false;
let ytdlpHealthHits = 0;
const ALERT_CHAT = -100777;
// Tailscale machines: laptop (tag:ytdlp, can be switched off), desktop (online but no ffmpeg),
// phone (tag:ytdlp, not connected) and tv (no tag, so never used).
let laptopUp = false;
const downloadsBy = { laptop: 0, render: 0 };
const ytdlpRequests = [];
const healthy = (node) => ({ ok: true, node, os: 'Linux', yt_dlp: '2026.12.01', ffmpeg: 'ffmpeg version 7.1', js_runtime: 'deno: deno 2.5', free_mb: 40960, missing: [], warnings: [] });

const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url, 'http://x');
  const json = (o, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };

  if (url.pathname.startsWith(`/bot${TOKEN}/`)) {
    const method = url.pathname.split('/').pop();
    const ct = req.headers['content-type'] || '';
    const params = ct.includes('json') ? JSON.parse(body.toString()) : { multipart: true, bytes: body.length };
    if (ct.includes('multipart')) {
      const m = body.toString('latin1').match(/name="chat_id"\r\n\r\n([^\r]+)/);
      params.chat_id = m && m[1];
      params.uploadField = body.toString('latin1').match(/name="(video|photo|document|audio|animation)"; filename="([^"]+)"/)?.slice(1);
    }
    calls.push({ method, params });
    const message_id = nextId++;
    if (method === 'sendVideo') return json({ ok: true, result: { message_id, video: { file_id: `FILE_${message_id}` } } });
    if (method === 'sendPhoto') return json({ ok: true, result: { message_id, photo: [{ file_id: `PHOTO_${message_id}` }] } });
    if (method === 'sendAudio') return json({ ok: true, result: { message_id, audio: { file_id: `AUDIO_${message_id}` } } });
    if (method === 'sendDocument') return json({ ok: true, result: { message_id, document: { file_id: `DOC_${message_id}` } } });
    return json({ ok: true, result: { message_id } });
  }

  if (url.pathname === '/cobalt/') {
    assert.equal(req.headers.authorization, 'Api-Key test-key');
    const { url: link } = JSON.parse(body.toString());
    if (link.includes('/status/1')) return json({ status: 'tunnel', url: `http://127.0.0.1:${MOCK_PORT}/media/small-chunked`, filename: 'twitter_1.mp4' });
    if (link.includes('/video/2')) return json({ status: 'tunnel', url: `http://127.0.0.1:${MOCK_PORT}/media/big`, filename: 'tiktok_2.mp4' });
    if (link.includes('/p/PICK')) return json({ status: 'picker', picker: [
      { type: 'photo', url: `http://127.0.0.1:${MOCK_PORT}/media/photo` },
      { type: 'video', url: `http://127.0.0.1:${MOCK_PORT}/media/small` },
    ] });
    return json({ status: 'error', error: { code: 'error.api.content.post.private' } });
  }

  if (url.pathname === '/ts/api/v2/oauth/token') {
    const form = new URLSearchParams(body.toString());
    assert.equal(form.get('client_id'), 'ts-client');
    assert.equal(form.get('client_secret'), 'ts-secret');
    return json({ access_token: 'ts-token', token_type: 'Bearer', expires_in: 3600 });
  }
  if (url.pathname === '/ts/api/v2/tailnet/-/devices') {
    assert.equal(req.headers.authorization, 'Bearer ts-token');
    const dev = (hostname, tags, connectedToControl) => ({ name: `${hostname}.tail1234.ts.net`, hostname, tags, connectedToControl });
    return json({ devices: [dev('laptop', ['tag:ytdlp'], true), dev('desktop', ['tag:ytdlp'], true), dev('phone', ['tag:ytdlp'], false), dev('tv', [], true)] });
  }
  // Machines reached over Tailscale Funnel (TAILSCALE_NODE_URL points them here).
  if (url.pathname === '/node/laptop/health') {
    if (!laptopUp) return req.socket.destroy(); // machine is off: connection drops
    assert.equal(req.headers.authorization, 'Bearer home-key');
    return json(healthy('laptop'));
  }
  if (url.pathname === '/node/desktop/health') return json({ ...healthy('desktop'), ok: false, ffmpeg: null, missing: ['ffmpeg'] });
  if (url.pathname === '/node/laptop/download') {
    const { url: link } = JSON.parse(body.toString());
    downloadsBy.laptop++;
    if (link.includes('/video/4')) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': SMALL.length, 'x-filename': 'tiktok_4.mp4', 'x-node': 'laptop' });
      return res.end(SMALL);
    }
    return json({ error: 'yt-dlp crashed' }, 500); // another machine may do better
  }

  // The yt-dlp service from ../extractor on a fixed address, like a free Render service (YTDLP_API_URL).
  // It "sleeps" at first, like a free host: one placeholder page before /health answers.
  if (url.pathname === '/ytdlp/health') {
    ytdlpHealthHits++;
    if (!ytdlpAwake) {
      ytdlpAwake = true;
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html>Waking up...</html>');
    }
    return json({ ok: true });
  }
  if (url.pathname === '/ytdlp/download') {
    assert.equal(req.headers.authorization, 'Bearer home-key');
    const request = JSON.parse(body.toString());
    const link = request.url;
    ytdlpRequests.push(request);
    if (link.includes('/video/6') && request.options?.mode === 'audio') {
      downloadsBy.render++;
      res.writeHead(200, { 'content-type': 'audio/ogg', 'content-length': 4000, 'x-filename': 'tiktok_6.opus', 'x-title': 'Song', 'x-uploader': 'Band' });
      return res.end(media(4000));
    }
    if (link.includes('/video/7')) {
      // A slow download, so the same link sent again arrives while this one is still running.
      downloadsBy.render++;
      await new Promise((r) => setTimeout(r, 2500));
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': SMALL.length, 'x-filename': 'tiktok_7.mp4', 'x-title': 'Slow one' });
      return res.end(SMALL);
    }
    if (link.includes('/video/3') || link.includes('/video/5')) {
      downloadsBy.render++;
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': SMALL.length,
        'x-filename': 'tiktok_3.mp4',
        'x-title': encodeURIComponent('Home clip 3'),
      });
      return res.end(SMALL);
    }
    return json({ error: 'busy' }, 503); // not final, so cobalt is tried next
  }

  if (url.pathname === '/media/small') {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': SMALL.length });
    return res.end(SMALL);
  }
  if (url.pathname === '/media/small-chunked') {
    res.writeHead(200, { 'content-type': 'video/mp4' }); // no length: exercises multipart path
    return res.end(SMALL);
  }
  if (url.pathname === '/media/big') {
    res.writeHead(200, { 'content-type': 'video/mp4' });
    return res.end(BIG);
  }
  if (url.pathname === '/media/photo') {
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': 5000 });
    return res.end(media(5000));
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

// ---- wrangler dev ------------------------------------------------------------------
// A copy of wrangler.toml: the free setup as is, or with containers (stub image) for --container.
const configPath = '.wrangler-e2e.toml';
let config = readFileSync('wrangler.toml', 'utf8');
if (CONTAINER) {
  config = withContainers(config, { dockerfile: 'test/e2e/container/Dockerfile', buildContext: '../extractor' });
} else {
  assert.ok(!/\[\[containers\]\]/.test(config), 'wrangler.toml must deploy on the free plan (no containers)');
  config += '\n[dev]\nenable_containers = false\n';
}
writeFileSync(configPath, config);
const persist = mkdtempSync(join(tmpdir(), 'tgvdl-'));
const devVars = '.dev.vars';
const hadDevVars = existsSync(devVars);
const oldDevVars = hadDevVars ? readFileSync(devVars, 'utf8') : null;
writeFileSync(
  devVars,
  [
    `TELEGRAM_BOT_TOKEN=${TOKEN}`,
    `ALLOWED_USER_ID=${USER}`,
    `TELEGRAM_API_BASE=http://127.0.0.1:${MOCK_PORT}`,
    `COBALT_API_URL=http://127.0.0.1:${MOCK_PORT}/cobalt/`,
    'COBALT_API_KEY=test-key',
    `YTDLP_API_URL=http://127.0.0.1:${MOCK_PORT}/ytdlp/`,
    'YTDLP_API_KEY=home-key',
    'PUBLIC_BASE_URL=https://tg-video-dl.example.workers.dev',
    `EXTRACTORS=${CONTAINER ? 'container,cobalt' : 'ytdlp,cobalt'}`,
    'CONTAINER_INSTANCE=lite',
    'FFMPEG=on',
    'COBALT=on',
    'TAILSCALE_OAUTH_CLIENT_ID=ts-client',
    'TAILSCALE_OAUTH_CLIENT_SECRET=ts-secret',
    `TAILSCALE_API_BASE=http://127.0.0.1:${MOCK_PORT}/ts`,
    `TAILSCALE_NODE_URL=http://127.0.0.1:${MOCK_PORT}/node/{hostname}/`,
    `ALERT_CHAT_ID=${ALERT_CHAT}`,
    'WAKE_RETRY_SECONDS=1',
  ].join('\n')
);
execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'tg-video-dl', '--local', '--persist-to', persist, '-c', configPath], {
  stdio: 'ignore',
  env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
});
const dev = spawn('npx', ['wrangler', 'dev', '-c', configPath, '--test-scheduled', '--port', String(WORKER_PORT), '--persist-to', persist, '--ip', '127.0.0.1'], {
  env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true, // own process group, so the whole wrangler/workerd tree can be stopped
});
let devLog = '';
dev.stdout.on('data', (d) => (devLog += d));
dev.stderr.on('data', (d) => (devLog += d));

const base = `http://127.0.0.1:${WORKER_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(250);
  }
  throw new Error('timed out');
}

const secret = createHash('sha256').update(`webhook:${TOKEN}`).digest('hex').slice(0, 48);
let updateId = 1;
const send = (message, headers = {}) =>
  fetch(`${base}/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret, ...headers },
    body: JSON.stringify({ update_id: updateId++, message: { message_id: updateId, date: 0, chat: { id: USER, type: 'private' }, from: { id: USER }, ...message } }),
  });
const press = (data, messageId, message = {}) =>
  fetch(`${base}/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify({
      update_id: updateId++,
      callback_query: { id: `cq${updateId}`, from: { id: USER }, data, message: { message_id: messageId, date: 0, chat: { id: USER, type: 'private' }, ...message } },
    }),
  });
const callsSince = (n) => calls.slice(n);
const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push(['ok', name]);
  } catch (e) {
    results.push(['FAIL', name, e.message]);
  }
};

try {
  await waitFor(async () => (await fetch(base + '/')).ok, CONTAINER ? 300000 : 60000);

  if (CONTAINER) {
    await check('container: yt-dlp runs in the container, file lands in R2 and is sent', async () => {
      const n = calls.length;
      await send({ text: 'https://x.com/someone/status/777' });
      const v = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'), 180000);
      assert.ok(v.params.bytes > 3 * MB, 'upload body should contain the 3 MB file from the container');
      const dl = calls.slice(n).find((c) => c.method === 'sendVideo');
      assert.ok(dl, 'sent as a video');
      const s = await (async () => {
        const n2 = calls.length;
        await send({ text: '/recent' });
        return waitFor(async () => callsSince(n2).find((c) => c.method === 'sendMessage' && c.params.parse_mode === 'HTML'));
      })();
      assert.match(s.params.text, /Stub clip from https:\/\/x\.com\/someone\/status\/777/, 'title from yt-dlp saved in D1');
    });
    await check('container: a private post reports the yt-dlp error', async () => {
      const n = calls.length;
      await send({ text: 'https://www.tiktok.com/@private/video/888' });
      const e = await waitFor(async () => callsSince(n).find((c) => c.method === 'editMessageText' && c.params.text.startsWith('❌')), 120000);
      assert.match(e.params.text, /private/i);
    });
  }

  await check('rejects a webhook without the secret', async () => {
    const r = await send({ text: '/start' }, { 'x-telegram-bot-api-secret-token': 'nope' });
    assert.equal(r.status, 403);
  });

  await check('ignores strangers, but tells them their ID on /start', async () => {
    const n = calls.length;
    await fetch(`${base}/telegram`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify({ update_id: 99, message: { message_id: 1, chat: { id: 777, type: 'private' }, from: { id: 777 }, text: 'https://x.com/a/status/1' } }),
    });
    await sleep(500);
    assert.equal(callsSince(n).length, 0);
    await fetch(`${base}/telegram`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify({ update_id: 100, message: { message_id: 2, chat: { id: 777, type: 'private' }, from: { id: 777 }, text: '/start' } }),
    });
    await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && /private/.test(c.params.text)));
  });

  // The free setup: the yt-dlp service on your machine, then cobalt
  // (the container mode sends these links to the container instead).
  if (!CONTAINER) {
    await check('free setup: a sleeping yt-dlp service is woken while the link waits on the queue, then it is saved and sent', async () => {
      const n = calls.length;
      await send({ text: 'https://www.tiktok.com/@u/video/3' });
      const w = await waitFor(async () => callsSince(n).find((c) => c.method === 'editMessageText' && /waking up/.test(c.params.text)), 30000);
      assert.match(w.params.text, /waiting in the queue/);
      const v = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'), 60000);
      assert.ok(v.params.bytes > 2 * MB, 'upload body should contain the 2 MB file from the yt-dlp service');
      assert.ok(ytdlpAwake, 'woke the service with /health first');
      assert.equal(downloadsBy.render, 1, 'no Tailscale machine was ready, so the fixed service did it');
      assert.equal(downloadsBy.laptop, 0);
    });

    await check('Tailscale: a link goes to an online machine that passes its check', async () => {
      laptopUp = true;
      const n = calls.length;
      await send({ text: 'https://www.tiktok.com/@u/video/4' });
      await waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'), 60000);
      assert.equal(downloadsBy.laptop, 1);
    });

    await check('Tailscale: when a machine fails the download, the next machine takes it', async () => {
      ytdlpAwake = false; // the fixed service is asleep again, so the laptop is tried first
      const n = calls.length;
      await send({ text: 'https://www.tiktok.com/@u/video/5' });
      await waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'), 60000);
      assert.ok(downloadsBy.laptop >= 2, 'laptop tried first');
      assert.equal(downloadsBy.render, 2, 'then the fixed service, once it woke');
    });

    await check('D1 records which machine downloaded each file', async () => {
      const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'tg-video-dl', '--local', '--persist-to', persist, '-c', configPath, '--json',
        '--command', "SELECT source_url, node FROM videos WHERE status = 'success' ORDER BY id"], { encoding: 'utf8', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
      const rows = JSON.parse(out)[0].results;
      const node = (id) => rows.find((r) => r.source_url.endsWith(`/video/${id}`))?.node;
      assert.equal(node(3), '127.0.0.1:9911');
      assert.equal(node(4), 'laptop');
      assert.equal(node(5), '127.0.0.1:9911');
    });

    const cron = async () => {
      const n = calls.length;
      const r = await fetch(`${base}/__scheduled?cron=*/5+*+*+*+*`);
      assert.equal(r.status, 200);
      await sleep(300);
      return callsSince(n).filter((c) => c.method === 'sendMessage' && Number(c.params.chat_id) === ALERT_CHAT).map((c) => c.params.text).join('\n');
    };
    await check('monitor: alerts the channel once per change, after two failed checks', async () => {
      const hits = ytdlpHealthHits;
      let a = await cron();
      assert.match(a, /laptop joined the download pool/);
      assert.doesNotMatch(a, /127\.0\.0\.1/, 'fixed addresses like Render are not pinged, so they can sleep');
      assert.doesNotMatch(a, /desktop|phone/, 'one failed check is not enough to alert');
      a = await cron();
      assert.match(a, /desktop is down: missing ffmpeg/);
      assert.match(a, /phone is down: not connected to Tailscale/);
      a = await cron();
      assert.equal(a, '', 'no repeat alerts');
      laptopUp = false;
      a = await cron();
      assert.equal(a, '');
      a = await cron();
      assert.match(a, /laptop is down: unreachable/);
      laptopUp = true;
      a = await cron();
      assert.match(a, /laptop is back online/);
      assert.equal(ytdlpHealthHits, hits, 'the cron never called the fixed service');
    });

    await check('/nodes shows which machines are ready', async () => {
      const n = calls.length;
      await send({ text: '/nodes' });
      const m = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && /machines ready/.test(c.params.text)));
      assert.match(m.params.text, /^2 of 4 yt-dlp machines ready/);
      assert.match(m.params.text, /✅ laptop: yt-dlp 2026\.12\.01, ffmpeg, deno, 40\.0 GB free/);
      assert.match(m.params.text, /❌ desktop: missing ffmpeg/);
    });

    await check('small tweet video: saved to R2, uploaded with sendVideo, buttons attached', async () => {
      const n = calls.length;
      const r = await send({ text: 'save this https://x.com/someone/status/1?s=20' });
      assert.equal(r.status, 200);
      const v = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'));
      assert.equal(v.params.multipart, true);
      assert.ok(v.params.bytes > 2 * MB, 'upload body should contain the 2 MB file');
      assert.equal(v.params.uploadField[0], 'video');
      assert.ok(callsSince(n).some((c) => c.method === 'deleteMessage'), 'status message cleaned up');
    });

    let watchUrl;
    await check('same link again: re-sent from cache by file_id, no new download', async () => {
      const n = calls.length;
      await send({ text: 'https://twitter.com/someone/status/1' });
      const v = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'));
      assert.equal(v.params.video, 'FILE_' + v.params.video.split('_')[1]);
      assert.ok(!v.params.multipart);
      watchUrl = v.params.reply_markup.inline_keyboard[0][0].url;
    });

    await check('signed link streams the file with Range support; bad signature is refused', async () => {
      const local = new URL(watchUrl);
      const u = `${base}${local.pathname}${local.search}`;
      const full = await fetch(u);
      assert.equal(full.status, 200);
      const buf = Buffer.from(await full.arrayBuffer());
      assert.equal(buf.length, SMALL.length);
      assert.ok(buf.equals(SMALL));
      const part = await fetch(u, { headers: { range: 'bytes=100-199' } });
      assert.equal(part.status, 206);
      assert.equal(part.headers.get('content-range'), `bytes 100-199/${SMALL.length}`);
      assert.ok(Buffer.from(await part.arrayBuffer()).equals(SMALL.subarray(100, 200)));
      const bad = await fetch(u.replace(/sig=[^&]+/, 'sig=xxx'));
      assert.equal(bad.status, 403);
    });

    await check('60 MB TikTok: stored in R2, sent as a link (over the 50 MB bot limit)', async () => {
      const n = calls.length;
      await send({ text: 'https://www.tiktok.com/@u/video/2' });
      const m = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && /over Telegram/.test(c.params.text || '')), 60000);
      const dl = m.params.reply_markup.inline_keyboard[0][1].url;
      const local = new URL(dl);
      const head = await fetch(`${base}${local.pathname}${local.search}`, { method: 'HEAD' });
      assert.equal(Number(head.headers.get('content-length')), BIG.length);
      assert.match(head.headers.get('content-disposition'), /^attachment/);
      assert.ok(!callsSince(n).some((c) => c.method === 'sendVideo'));
    });

    await check('Instagram carousel: photo + video both saved and sent', async () => {
      const n = calls.length;
      await send({ text: 'https://www.instagram.com/p/PICK/' });
      await waitFor(async () => callsSince(n).some((c) => c.method === 'sendPhoto') && callsSince(n).some((c) => c.method === 'sendVideo'));
    });

    await check('private post: clear error in the status message', async () => {
      const n = calls.length;
      await send({ text: 'https://www.instagram.com/reel/PRIVATE1/' });
      const e = await waitFor(async () => callsSince(n).find((c) => c.method === 'editMessageText' && c.params.text.startsWith('❌')));
      assert.match(e.params.text, /private/);
    });

    await check('/stats and /recent read from D1', async () => {
      const n = calls.length;
      await send({ text: '/stats' });
      const s = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && /Downloaded:/.test(c.params.text)));
      assert.match(s.params.text, /Downloaded: 7 \(failed: 1\)/);
      const n2 = calls.length;
      await send({ text: '/recent' });
      const r = await waitFor(async () => callsSince(n2).find((c) => c.method === 'sendMessage' && c.params.parse_mode === 'HTML'));
      assert.match(r.params.text, /Watch<\/a>/);
    });
  }

  if (!CONTAINER) {
    let menuId;
    await check('/settings shows the menu; a tap changes and saves a setting', async () => {
      const n = calls.length;
      await send({ text: '/settings' });
      const m = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && /Audio format: mp3/.test(c.params.text)));
      const buttons = m.params.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
      assert.ok(buttons.includes('st:o:audioFormat') && buttons.includes('st:r'));
      menuId = 9000;
      const n2 = calls.length;
      await press('st:o:audioFormat', menuId);
      const choices = await waitFor(async () => callsSince(n2).find((c) => c.method === 'editMessageText'));
      assert.ok(choices.params.reply_markup.inline_keyboard.flat().some((b) => b.text.includes('✅') && b.text.includes('mp3')));
      const n3 = calls.length;
      await press('st:s:audioFormat:4', menuId); // opus
      const saved = await waitFor(async () => callsSince(n3).find((c) => c.method === 'editMessageText'));
      assert.match(saved.params.text, /Audio format: opus/);
      assert.ok(callsSince(n2).filter((c) => c.method === 'answerCallbackQuery').length >= 2, 'taps are answered');
      assert.equal(String(callsSince(n3).find((c) => c.method === 'answerCallbackQuery').params.text), 'Saved');
    });

    await check('/audio sends your audio settings to yt-dlp and the result as audio', async () => {
      const n = calls.length;
      const before = ytdlpRequests.length;
      await send({ text: '/audio https://www.tiktok.com/@a/video/6' });
      const a = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendAudio'), 60000);
      const req = ytdlpRequests.slice(before).find((r) => r.url.includes('/video/6'));
      assert.equal(req.options.mode, 'audio');
      assert.equal(req.options.audioFormat, 'opus');
      assert.equal(req.options.audioBitrate, '128');
      assert.equal(a.params.uploadField[0], 'audio');
      assert.equal(a.params.uploadField[1], 'Song - Band.opus');
    });

    await check('a changed video setting makes a new copy; changing it back reuses the first', async () => {
      const run = async () => {
        const n = calls.length;
        await send({ text: 'https://www.tiktok.com/@u/video/3' });
        return waitFor(async () => callsSince(n).find((c) => c.method === 'sendVideo'), 60000);
      };
      const before = downloadsBy.render;
      await press(`st:s:quality:${['max', '2160', '1440', '1080', '720', '480', '360', '240', '144'].indexOf('720')}`, menuId);
      await run();
      assert.equal(downloadsBy.render, before + 1, '720p is a new download');
      assert.equal(ytdlpRequests.at(-1).options.quality, '720');
      await press('st:r', menuId);
      await waitFor(async () => calls.at(-1)?.method === 'answerCallbackQuery');
      await run();
      assert.equal(downloadsBy.render, before + 1, 'back on the defaults, the first copy is sent again');
    });
  }

  if (!CONTAINER) {
    await check('a failed link gets a Retry button that runs it again, and /failed lists it', async () => {
      const n = calls.length;
      await send({ text: 'https://www.instagram.com/reel/PRIVATE2/' });
      const e = await waitFor(async () => callsSince(n).find((c) => c.method === 'editMessageText' && c.params.text.startsWith('❌')));
      const retry = e.params.reply_markup.inline_keyboard[0][0];
      assert.equal(retry.text, '🔁 Retry');
      const n2 = calls.length;
      await press(retry.callback_data, e.params.message_id, { text: e.params.text });
      await waitFor(async () => callsSince(n2).find((c) => c.method === 'editMessageText' && /Queued again/.test(c.params.text)));
      const again = await waitFor(async () => callsSince(n2).find((c) => c.method === 'editMessageText' && c.params.text.startsWith('❌')));
      assert.notEqual(again.params.reply_markup.inline_keyboard[0][0].callback_data, retry.callback_data, 'the new failure has its own Retry');
      const n3 = calls.length;
      await send({ text: '/failed' });
      const f = await waitFor(async () => callsSince(n3).find((c) => c.method === 'sendMessage' && /failed in the last 30 days/.test(c.params.text)));
      assert.match(f.params.text, /PRIVATE2/);
      assert.match(f.params.reply_markup.inline_keyboard[0][0].callback_data, /^rt:\d+$/);
    });

    await check('the same link sent twice quickly is downloaded once, and both messages get it', async () => {
      const n = calls.length;
      const before = downloadsBy.render;
      await send({ text: 'https://www.tiktok.com/@u/video/7' });
      await sleep(300);
      await send({ text: 'https://www.tiktok.com/@u/video/7?again=1' });
      await waitFor(async () => callsSince(n).filter((c) => c.method === 'sendVideo').length >= 2, 60000);
      // Local queues run one job at a time, so here the second one finds the saved copy; the
      // waiting path for jobs that do run side by side on Cloudflare is in test/library.test.ts.
      assert.equal(downloadsBy.render, before + 1);
    });

    await check('Delete asks first, then removes the file from R2 so its links stop working', async () => {
      const v = calls.find((c) => c.method === 'sendVideo' && c.params.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data?.startsWith('rm:')));
      const keyboard = v.params.reply_markup;
      const del = keyboard.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('rm:'));
      const watch = keyboard.inline_keyboard[0][0].url.replace('https://tg-video-dl.example.workers.dev', base);
      assert.equal((await fetch(watch)).status, 200);
      const n = calls.length;
      await press(del.callback_data, 4242, { reply_markup: keyboard });
      const ask = await waitFor(async () => callsSince(n).find((c) => c.method === 'editMessageReplyMarkup'));
      const sure = ask.params.reply_markup.inline_keyboard.flat().find((b) => b.callback_data?.startsWith('rmy:'));
      assert.ok(sure, 'asks before deleting');
      assert.equal((await fetch(watch)).status, 200, 'nothing deleted yet');
      const n2 = calls.length;
      await press(sure.callback_data, 4242, { reply_markup: ask.params.reply_markup });
      await waitFor(async () => callsSince(n2).find((c) => c.method === 'answerCallbackQuery' && /Deleted from R2/.test(c.params.text || '')));
      assert.equal((await fetch(watch)).status, 404);
    });

    await check('/find searches saved titles; /storage shows how full R2 is', async () => {
      const n = calls.length;
      await send({ text: '/find home clip' });
      const f = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && c.params.parse_mode === 'HTML'));
      assert.match(f.params.text, /Home clip 3/);
      assert.doesNotMatch(f.params.text, /Slow one/);
      const n2 = calls.length;
      await send({ text: '/storage' });
      const s = await waitFor(async () => callsSince(n2).find((c) => c.method === 'sendMessage' && /^R2: /.test(c.params.text)));
      assert.match(s.params.text, /^R2: [\d.]+ MB of 10\.00 GB \(\d+%\), \d+ files\./);
      assert.match(s.params.reply_markup.inline_keyboard[0][0].callback_data, /^rm:\d+$/);
    });

    await check('inline sharing: @bot plus a word offers your saved files, and only to you', async () => {
      const inline = async (from, query) => {
        const n = calls.length;
        await fetch(`${base}/telegram`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
          body: JSON.stringify({ update_id: updateId++, inline_query: { id: `iq${updateId}`, from: { id: from }, query, offset: '' } }),
        });
        return (await waitFor(async () => callsSince(n).find((c) => c.method === 'answerInlineQuery'))).params;
      };
      const mine = await inline(USER, 'slow');
      assert.equal(mine.results.length, 1);
      assert.equal(mine.results[0].type, 'video');
      assert.match(mine.results[0].video_file_id, /^FILE_/);
      assert.equal(mine.is_personal, true);
      assert.equal((await inline(999, 'slow')).results.length, 0);
    });

    await check('the Monday summary goes to the channel', async () => {
      const n = calls.length;
      assert.equal((await fetch(`${base}/__scheduled?cron=0+6+*+*+1`)).status, 200);
      const m = await waitFor(async () => callsSince(n).find((c) => c.method === 'sendMessage' && /Your week/.test(c.params.text)));
      assert.equal(Number(m.params.chat_id), ALERT_CHAT);
      assert.match(m.params.text, /Saved: \d+ files?/);
      assert.match(m.params.text, /Failed: \d+\. \/failed/);
      assert.equal((await fetch(`${base}/__scheduled?cron=0+3+*+*+*`)).status, 200); // nightly cleanup: KEEP_DAYS is off
    });
  }

  await check('setup-webhook needs the bot token and registers the secret', async () => {
    const bad = await fetch(`${base}/setup-webhook`, { method: 'POST', headers: { 'x-setup-key': 'wrong' } });
    assert.equal(bad.status, 403);
    const n = calls.length;
    const ok = await fetch(`${base}/setup-webhook`, { method: 'POST', headers: { 'x-setup-key': TOKEN } });
    assert.equal(ok.status, 200);
    const c = callsSince(n).find((x) => x.method === 'setWebhook');
    assert.equal(c.params.secret_token, secret);
    assert.equal(c.params.url, 'https://tg-video-dl.example.workers.dev/telegram');
  });
} finally {
  try {
    process.kill(-dev.pid, 'SIGTERM');
  } catch {}
  mock.close();
  rmSync(configPath, { force: true });
  if (CONTAINER) {
    // wrangler leaves its local container proxies behind when stopped this way.
    await sleep(2000);
    try {
      const ids = execFileSync('docker', ['ps', '-aq', '--filter', 'name=tg-video-dl-YtdlpContainer'], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
      if (ids.length) execFileSync('docker', ['rm', '-f', ...ids], { stdio: 'ignore' });
    } catch {}
  }
  if (hadDevVars) writeFileSync(devVars, oldDevVars);
  else rmSync(devVars, { force: true });
  rmSync(persist, { recursive: true, force: true });
}

for (const r of results) console.log(r.join(' | '));
const failed = results.filter((r) => r[0] === 'FAIL').length;
if (failed) {
  console.log('\n--- wrangler dev log (tail) ---\n' + devLog.split('\n').slice(-60).join('\n'));
  process.exit(1);
}
console.log(`\nall ${results.length} end-to-end checks passed`);
process.exit(0);
