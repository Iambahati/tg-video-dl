import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, extractLinks } from '../src/platforms.ts';

test('detects the supported platforms and post IDs', () => {
  const cases = [
    ['https://x.com/someone/status/1790000000000000000?s=20', 'twitter', '1790000000000000000', 'https://x.com/someone/status/1790000000000000000'],
    ['https://mobile.twitter.com/a/status/42', 'twitter', '42', 'https://x.com/a/status/42'],
    ['https://www.instagram.com/reel/C1a2B3c4D5e/?igsh=abc', 'instagram', 'C1a2B3c4D5e', 'https://www.instagram.com/reel/C1a2B3c4D5e'],
    ['https://instagram.com/p/AbC_-1/', 'instagram', 'AbC_-1', 'https://www.instagram.com/p/AbC_-1'],
    ['https://www.tiktok.com/@user/video/7301234567890123456?lang=en', 'tiktok', '7301234567890123456', 'https://www.tiktok.com/@user/video/7301234567890123456'],
    ['https://vm.tiktok.com/ZMabc123/', 'tiktok', 'ZMabc123', 'https://vm.tiktok.com/ZMabc123'],
    ['https://youtu.be/dQw4w9WgXcQ?si=xyz', 'youtube', 'dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ'],
    ['https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=10', 'youtube', 'dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['https://www.youtube.com/shorts/abcdefghijk', 'youtube', 'abcdefghijk', 'https://www.youtube.com/shorts/abcdefghijk'],
  ];
  for (const [input, platform, postId, url] of cases) {
    const d = detectPlatform(input);
    assert.equal(d?.platform, platform, input);
    assert.equal(d.postId, postId, input);
    assert.equal(d.url, url, input);
  }
});

test('direct twimg links skip the extractor', () => {
  const d = detectPlatform('https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4?tag=12');
  assert.equal(d.platform, 'twitter');
  assert.equal(d.direct, true);
});

test('rejects unsupported and look-alike hosts', () => {
  assert.equal(detectPlatform('https://example.com/video.mp4'), null);
  assert.equal(detectPlatform('https://notx.com/a/status/1'), null);
  assert.equal(detectPlatform('https://x.com.evil.example/a/status/1'), null);
  assert.equal(detectPlatform('ftp://x.com/a/status/1'), null);
});

test('extracts several links from a message, de-duplicated, including entities', () => {
  const text = 'look (https://x.com/a/status/1?s=1) and x.com/a/status/1 and tiktok.com/@u/video/9 plus https://example.com';
  const msg = {
    text,
    entities: [
      { type: 'url', offset: text.indexOf('x.com/a/status/1 '), length: 'x.com/a/status/1'.length },
      { type: 'url', offset: text.indexOf('tiktok.com'), length: 'tiktok.com/@u/video/9'.length },
    ],
  };
  const links = extractLinks(msg);
  assert.deepEqual(
    links.map((l) => l.url),
    ['https://x.com/a/status/1', 'https://www.tiktok.com/@u/video/9']
  );
});

test('reads text_link entities and captions', () => {
  const links = extractLinks({
    caption: 'this one',
    caption_entities: [{ type: 'text_link', offset: 0, length: 4, url: 'https://www.instagram.com/reel/XYZ/' }],
  });
  assert.equal(links[0].platform, 'instagram');
});
