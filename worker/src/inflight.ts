// Links being downloaded right now. When the same link (with the same settings) is sent again
// before the first download finishes, the second job waits for the first one's result instead
// of downloading and storing the file a second time.

import type { Env, Job } from './types.ts';

/** After this long a claim is treated as abandoned (the job crashed) and can be taken over. */
const STALE_MS = 30 * 60 * 1000;

export const jobOwner = (job: Job) => job.id || `${job.chatId}:${job.statusId ?? job.replyTo}`;
export const inflightKey = (url: string, variant: string) => `${url}#${variant}`;

/** true: this job downloads the link. false: another job is on it, and this one was added as a waiter. */
export async function claim(env: Env, key: string, job: Job): Promise<boolean> {
  const db = env.DB;
  const owner = jobOwner(job);
  const now = new Date();
  const inserted = await db
    .prepare(`INSERT OR IGNORE INTO inflight (key, owner, waiters, started_at) VALUES (?, ?, '[]', ?)`)
    .bind(key, owner, now.toISOString())
    .run();
  if (inserted.meta?.changes) return true;

  const row = await db.prepare('SELECT owner, started_at FROM inflight WHERE key = ?').bind(key).first<{ owner: string; started_at: string }>();
  if (!row) return claim(env, key, job); // released in between
  if (row.owner === owner) return true; // this job again (a queue retry)
  if (now.getTime() - Date.parse(row.started_at) > STALE_MS) {
    const taken = await db
      .prepare('UPDATE inflight SET owner = ?, started_at = ? WHERE key = ? AND owner = ?')
      .bind(owner, now.toISOString(), key, row.owner)
      .run();
    if (taken.meta?.changes) return true;
  }
  const added = await db
    .prepare(`UPDATE inflight SET waiters = json_insert(waiters, '$[#]', json(?)) WHERE key = ?`)
    .bind(JSON.stringify(job), key)
    .run();
  return added.meta?.changes ? false : claim(env, key, job);
}

/** Ends this job's claim and returns the jobs that were waiting for it. */
export async function release(env: Env, key: string, job: Job): Promise<Job[]> {
  const row = await env.DB.prepare('DELETE FROM inflight WHERE key = ? AND owner = ? RETURNING waiters')
    .bind(key, jobOwner(job))
    .first<{ waiters: string }>();
  if (!row) return [];
  try {
    return JSON.parse(row.waiters) as Job[];
  } catch {
    return [];
  }
}
