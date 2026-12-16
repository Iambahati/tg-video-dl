import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeD1, fakeR2, fakeTelegram } from './helpers/d1.ts';
import { insertVideo } from '../src/db.ts';
import { claim, release } from '../src/inflight.ts';
import { failedText, handleRetryCallback, recordFailure } from '../src/failures.ts';
import { checkStorage, cleanup, handleDeleteCallback, inlineResult, searchSaved, storageMessage, weeklySummary } from '../src/library.ts';
import type { Env, Job, VideoRow } from '../src/types.ts';

const USER = 555;
const GB = 1024 ** 3;

function setup(vars: Partial<Env> = {}) {
  const bucket = fakeR2();
  const env = { TELEGRAM_BOT_TOKEN: 't', ALLOWED_USER_ID: String(USER), DB: fakeD1(), BUCKET: bucket, ...vars } as unknown as Env;
  return { env, bucket };
}

const job = (id: string, chatId = USER): Job => ({
  id,
  chatId,
  userId: USER,
  replyTo: 1,
  statusId: 2,
  link: { platform: 'tiktok', label: 'TikTok', postId: '1', url: 'https://www.tiktok.com/@u/video/1' },
  sourceUrl: 'https://www.tiktok.com/@u/video/1',
  baseUrl: 'https://bot.example',
});

async function save(env: Env, bucket: ReturnType<typeof fakeR2>, row: Partial<VideoRow> & { r2_key: string }, daysAgo = 0) {
  const id = await insertVideo(env.DB, { telegram_user_id: USER, chat_id: USER, source_url: 'https://x.com/a/status/1', platform: 'Twitter / X', status: 'success', filesize_bytes: 1000, ...row });
  if (daysAgo) await env.DB.prepare('UPDATE videos SET created_at = ? WHERE id = ?').bind(new Date(Date.now() - daysAgo * 86400_000).toISOString(), id).run();
  bucket.objects.set(row.r2_key, row.filesize_bytes ?? 1000);
  return id!;
}

test('the same link sent twice at once is downloaded once; the second job waits for it', async () => {
  const { env } = setup();
  const key = 'https://www.tiktok.com/@u/video/1#abc';
  assert.equal(await claim(env, key, job('a')), true);
  assert.equal(await claim(env, key, job('b', 777)), false, 'second job waits');
  assert.equal(await claim(env, key, job('a')), true, 'a queue retry of the first job keeps its claim');
  const waiters = await release(env, key, job('a'));
  assert.deepEqual(waiters.map((w) => [w.id, w.chatId]), [['b', 777]]);
  assert.equal(await claim(env, key, job('c')), true, 'free again after release');
  // A claim left behind by a crashed job is taken over after 30 minutes.
  await env.DB.prepare('UPDATE inflight SET started_at = ?').bind(new Date(Date.now() - 31 * 60_000).toISOString()).run();
  assert.equal(await claim(env, key, job('d')), true);
});

test('failures get a Retry button; a second tap does not queue the link twice', async () => {
  const { env } = setup();
  const tgm = fakeTelegram();
  try {
    const id = await recordFailure(env, job('a'), 'That post is private.');
    const f = await failedText(env, USER);
    assert.match(f.text, /1 failed in the last 30 days/);
    assert.match(f.text, /That post is private/);
    assert.equal(f.reply_markup?.inline_keyboard[0][0].callback_data, `rt:${id}`);
    const queued: Job[] = [];
    const tap = () =>
      handleRetryCallback(
        { id: 'q', from: { id: USER }, data: `rt:${id}`, message: { message_id: 50, chat: { id: USER, type: 'private' }, text: '❌ That post is private.' } },
        env,
        async (j) => void queued.push(j)
      );
    await tap();
    await tap();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].statusId, 50, 'the failure message becomes the status message');
    assert.notEqual(queued[0].id, 'a', 'a retry is a new job');
    assert.match(String(tgm.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.params.text), /Already/);
    assert.match((await failedText(env, USER)).text, /Nothing has failed/);
  } finally {
    tgm.restore();
  }
});

test('storage: a warning at 80% once, nightly cleanup of old files, and the Delete button', async () => {
  const { env, bucket } = setup({ STORAGE_LIMIT_GB: '1', KEEP_DAYS: '30' });
  const tgm = fakeTelegram();
  try {
    const old = await save(env, bucket, { r2_key: 'old.mp4', filesize_bytes: 0.5 * GB }, 40);
    const fresh = await save(env, bucket, { r2_key: 'new.mp4', filesize_bytes: 0.35 * GB, title: 'Fresh' });
    assert.match(String(await checkStorage(env)), /85% full/);
    assert.equal(await checkStorage(env), null, 'warned once');
    assert.match((await storageMessage(env)).text, /Biggest files:\n1\. 512\.0 MB/);

    assert.deepEqual(await cleanup(env), { files: 1, bytes: 0.5 * GB });
    assert.equal(bucket.objects.has('old.mp4'), false);
    assert.equal(bucket.objects.has('new.mp4'), true);
    assert.equal((await env.DB.prepare('SELECT status FROM videos WHERE id = ?').bind(old).first<{ status: string }>())?.status, 'deleted');

    const msg = { message_id: 9, chat: { id: USER, type: 'private' }, reply_markup: { inline_keyboard: [[{ text: '▶️ Watch', url: 'https://x' }], [{ text: '🗑 Delete from R2', callback_data: `rm:${fresh}` }]] } };
    await handleDeleteCallback({ id: '1', from: { id: USER }, data: `rm:${fresh}`, message: msg }, env);
    assert.equal(bucket.objects.has('new.mp4'), true, 'first tap only asks');
    const asked = tgm.calls.filter((c) => c.method === 'editMessageReplyMarkup').at(-1)!.params.reply_markup as { inline_keyboard: { callback_data?: string }[][] };
    assert.deepEqual(asked.inline_keyboard[1].map((b) => b.callback_data), [`rmy:${fresh}`, `rmn:${fresh}`]);
    await handleDeleteCallback({ id: '2', from: { id: USER }, data: `rmy:${fresh}`, message: msg }, env);
    assert.equal(bucket.objects.has('new.mp4'), false);
    await handleDeleteCallback({ id: '3', from: { id: 999 }, data: `rmy:${fresh}`, message: { ...msg, chat: { id: 999, type: 'private' } } }, env);
    assert.equal(tgm.calls.at(-1)?.params.text, 'Not allowed.');
  } finally {
    tgm.restore();
  }
});

test('/find matches every word in titles, authors and links; inline results use the right file type', async () => {
  const { env, bucket } = setup();
  await save(env, bucket, { r2_key: 'a.mp4', title: 'Funny cat 100%', uploader: 'Ann', telegram_file_id: 'V1', telegram_kind: 'video' });
  await save(env, bucket, { r2_key: 'b.mp3', title: 'Cat song', uploader: 'Band', telegram_file_id: 'A1', telegram_kind: 'audio' });
  await save(env, bucket, { r2_key: 'c.mp4', title: 'Dog', source_url: 'https://www.tiktok.com/@cat/video/9' });
  const find = (q: string, withFileId = false) => searchSaved(env, q.split(' '), { userId: USER, chatId: USER, withFileId });
  assert.deepEqual((await find('cat')).map((r) => r.r2_key), ['c.mp4', 'b.mp3', 'a.mp4']);
  assert.deepEqual((await find('cat ann')).map((r) => r.r2_key), ['a.mp4']);
  assert.deepEqual((await find('100%')).map((r) => r.r2_key), ['a.mp4']);
  assert.deepEqual((await find('%')).map((r) => r.r2_key), ['a.mp4'], '% is a plain character, not a wildcard');
  const inline = (await find('cat', true)).map(inlineResult);
  assert.deepEqual(inline.map((r) => r?.type), ['audio', 'video']);
  assert.equal(inline[1]?.video_file_id, 'V1');
});

test('the Monday summary counts the week', async () => {
  const { env, bucket } = setup();
  const tgm = fakeTelegram();
  try {
    await save(env, bucket, { r2_key: 'a.mp4', platform: 'TikTok', filesize_bytes: 2 * 1024 * 1024 });
    await save(env, bucket, { r2_key: 'b.mp4', platform: 'TikTok' }, 10);
    await recordFailure(env, job('x'), 'Private');
    const text = String(await weeklySummary(env));
    assert.match(text, /Saved: 1 file, 2\.0 MB \(TikTok 1\)/);
    assert.match(text, /Failed: 1\. \/failed/);
    assert.equal(tgm.calls.at(-1)?.method, 'sendMessage');
    assert.equal(await weeklySummary({ ...env, WEEKLY_SUMMARY: 'off' }), null);
  } finally {
    tgm.restore();
  }
});
