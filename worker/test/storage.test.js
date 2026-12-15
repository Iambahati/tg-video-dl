import test from 'node:test';
import assert from 'node:assert/strict';
import { PART_SIZE, TooLargeError, objectKey, pickExtension, putResponse } from '../src/storage.js';

function fakeBucket() {
  const objects = new Map();
  const log = [];
  return {
    objects,
    log,
    async put(key, value) {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, bytes);
      log.push(['put', key, bytes.byteLength]);
      return { key, size: bytes.byteLength };
    },
    async createMultipartUpload(key) {
      const parts = [];
      log.push(['mpu', key]);
      return {
        async uploadPart(n, data) {
          assert.ok(data.byteLength <= PART_SIZE);
          parts.push({ n, data: data.slice() });
          return { partNumber: n, etag: `e${n}` };
        },
        async complete(list) {
          const total = parts.reduce((a, p) => a + p.data.byteLength, 0);
          const out = new Uint8Array(total);
          let off = 0;
          for (const p of parts.sort((a, b) => a.n - b.n)) {
            out.set(p.data, off);
            off += p.data.byteLength;
          }
          objects.set(key, out);
          log.push(['complete', key, list.length]);
          return { key, size: total };
        },
        async abort() {
          log.push(['abort', key]);
        },
      };
    },
  };
}

// Response with no content-length, delivered in uneven chunks.
function chunked(total, chunk = 3 * 1024 * 1024 + 7) {
  let sent = 0;
  const body = new ReadableStream({
    pull(c) {
      if (sent >= total) return c.close();
      const n = Math.min(chunk, total - sent);
      const buf = new Uint8Array(n);
      for (let i = 0; i < n; i++) buf[i] = (sent + i) % 251;
      sent += n;
      c.enqueue(buf);
    },
  });
  return new Response(body);
}

test('small unknown-length bodies use a single put', async () => {
  const b = fakeBucket();
  const obj = await putResponse(b, 'k', chunked(1234), { maxBytes: 1e9 });
  assert.equal(obj.size, 1234);
  assert.deepEqual(b.log, [['put', 'k', 1234]]);
});

test('large unknown-length bodies stream as equal-size multipart parts', async () => {
  const b = fakeBucket();
  const total = PART_SIZE * 2 + 5000;
  const obj = await putResponse(b, 'k', chunked(total), { maxBytes: 1e9 });
  assert.equal(obj.size, total);
  assert.deepEqual(b.log.at(-1), ['complete', 'k', 3]);
  const data = b.objects.get('k');
  for (const i of [0, PART_SIZE - 1, PART_SIZE, total - 1]) assert.equal(data[i], i % 251);
});

test('over-limit bodies abort', async () => {
  const b = fakeBucket();
  await assert.rejects(putResponse(b, 'k', chunked(PART_SIZE * 2), { maxBytes: Math.floor(PART_SIZE * 1.5) }), TooLargeError);
  assert.deepEqual(b.log.at(-1), ['abort', 'k']);
  const declared = new Response('x'.repeat(10), { headers: { 'content-length': '999999999' } });
  await assert.rejects(putResponse(b, 'k2', declared, { maxBytes: 1000 }), TooLargeError);
});

test('object keys and extensions', () => {
  const now = new Date('2026-12-15T10:00:00Z');
  assert.equal(objectKey({ platform: 'tiktok', postId: '73', hash: 'ab', index: 0, count: 1, ext: 'mp4', now }), 'media/tiktok/2026-12/73.mp4');
  assert.equal(objectKey({ platform: 'instagram', postId: null, hash: 'abcdef0123456789ff', index: 1, count: 3, ext: 'jpg', now }), 'media/instagram/2026-12/abcdef0123456789-2.jpg');
  assert.equal(pickExtension('clip.MP4', 'video/mp4'), 'mp4');
  assert.equal(pickExtension(undefined, 'image/jpeg; charset=x'), 'jpg');
  assert.equal(pickExtension(undefined, undefined), 'bin');
});
