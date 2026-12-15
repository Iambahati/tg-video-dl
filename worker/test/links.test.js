import test from 'node:test';
import assert from 'node:assert/strict';
import { signedUrl, verifySigned } from '../src/links.js';

test('signed links verify, and reject tampering and expiry', async () => {
  const now = Date.UTC(2026, 11, 15);
  const s = await signedUrl('https://w.example.workers.dev', 'media/tiktok/2026-12/7 1.mp4', 'secret', { ttlSeconds: 60, now });
  const u = new URL(s);
  assert.equal(await verifySigned(u, 'secret', now), 'media/tiktok/2026-12/7 1.mp4');
  assert.equal(await verifySigned(u, 'other', now), null);
  assert.equal(await verifySigned(u, 'secret', now + 61_000), null);
  const tampered = new URL(s.replace('tiktok', 'twitter'));
  assert.equal(await verifySigned(tampered, 'secret', now), null);
  const dl = new URL(await signedUrl('https://w.example.workers.dev', 'a/b.mp4', 'secret', { ttlSeconds: 60, download: true, now }));
  assert.equal(dl.searchParams.get('dl'), '1');
  assert.equal(await verifySigned(dl, 'secret', now), 'a/b.mp4');
});
