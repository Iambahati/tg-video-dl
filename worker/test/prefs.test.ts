import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPrefs, cobaltOptions, contentDisposition, defaultPrefs, fileName, variantOf } from '../src/prefs.ts';
import type { Env } from '../src/types.ts';

const env = { TELEGRAM_BOT_TOKEN: 't' } as Env;

test('defaults match the cobalt settings you use, and bad saved values fall back', () => {
  const d = defaultPrefs(env);
  assert.equal(d.quality, '1080');
  assert.equal(d.codec, 'h264');
  assert.equal(d.audioFormat, 'mp3');
  assert.equal(d.audioBitrate, '128');
  assert.equal(d.filenames, 'basic');
  assert.equal(d.gif, true);
  assert.equal(defaultPrefs({ ...env, VIDEO_QUALITY: '720' } as Env).quality, '720');
  const p = cleanPrefs({ quality: '9000', codec: 'av1', h265: 'yes', mode: 'audio' }, env);
  assert.equal(p.quality, '1080');
  assert.equal(p.codec, 'av1');
  assert.equal(p.h265, false);
  assert.equal(p.mode, 'audio');
  assert.deepEqual(cleanPrefs('not json', env), d);
});

test('each set of file settings gets its own saved copy', async () => {
  const d = defaultPrefs(env);
  assert.equal(await variantOf(d), await variantOf({ ...d }));
  assert.notEqual(await variantOf(d), await variantOf({ ...d, quality: '720' }));
  // An audio setting doesn't make a new copy of a video, and the other way round.
  assert.equal(await variantOf(d), await variantOf({ ...d, audioFormat: 'opus', filenames: 'nerdy' }));
  const audio = { ...d, mode: 'audio' as const };
  assert.equal(await variantOf(audio), await variantOf({ ...audio, quality: '720' }));
  assert.notEqual(await variantOf(audio), await variantOf({ ...audio, audioFormat: 'opus' }));
  assert.match(await variantOf(d), /^[0-9a-f]{12}$/);
});

test('cobalt gets its own field names', () => {
  const o = cobaltOptions({ ...defaultPrefs(env), metadata: false, dubLang: 'es' });
  assert.equal(o.videoQuality, '1080');
  assert.equal(o.youtubeVideoCodec, 'h264');
  assert.equal(o.disableMetadata, true);
  assert.equal(o.youtubeDubLang, 'es');
  assert.equal('subtitleLang' in o, false);
});

test('file names follow cobalt’s four styles', () => {
  const n = { title: 'Cat: the "movie"', author: 'Ann', service: 'youtube', id: 'abc', height: 1080, width: 1920, codec: 'avc1.64', ext: 'mp4', audio: false };
  assert.equal(fileName('classic', n), 'youtube_abc_1920x1080_avc1.mp4');
  assert.equal(fileName('basic', n), 'Cat the movie - Ann (1080p, avc1).mp4');
  assert.equal(fileName('pretty', n), 'Cat the movie - Ann (1080p, avc1, youtube).mp4');
  assert.equal(fileName('nerdy', n), 'Cat the movie - Ann (1080p, avc1, youtube, abc).mp4');
  assert.equal(fileName('classic', { ...n, audio: true, ext: 'mp3' }), 'youtube_abc_audio.mp3');
  assert.equal(fileName('basic', { ...n, audio: true, ext: 'mp3' }), 'Cat the movie - Ann.mp3');
  assert.equal(contentDisposition('inline', 'Café.mp4'), `inline; filename="Caf_.mp4"; filename*=UTF-8''Caf%C3%A9.mp4`);
});
