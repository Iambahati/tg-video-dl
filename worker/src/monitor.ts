// Checks your Tailscale yt-dlp machines on a schedule (wrangler.toml [triggers], every 5
// minutes) and tells your Telegram channel when one drops, comes back or joins. The last known
// state of each machine is kept in the D1 `nodes` table, so an alert goes out once per change.
//
// Fixed addresses in YTDLP_API_URL (like a free Render service) are left alone, so they can
// sleep when idle; a link that finds one asleep waits on the queue while it wakes.

import { checkNode, describe, ffmpegOn, listNodes, staticNodes, tailscaleEnabled, tailscaleNodes, tailscaleSkipNote, type NodeCheck, type YtdlpNode } from './nodes.ts';
import { tg } from './telegram.ts';
import type { Env, NodeRow } from './types.ts';

/** Failed checks in a row before a machine counts as down (one miss is often a blip). */
export const FAILS_BEFORE_ALERT = 2;
const TAILSCALE_API = 'tailscale-api';

const ids = (s?: string) =>
  (s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export function alertChat(env: Env): string | null {
  return env.ALERT_CHAT_ID || ids(env.ALLOWED_CHAT_IDS)[0] || ids(env.ALLOWED_USER_ID)[0] || null;
}

export interface MonitorResult {
  checks: NodeCheck[];
  alerts: string[];
}

export async function monitorNodes(env: Env): Promise<MonitorResult> {
  // With the ffmpeg switch off, or no Tailscale key, there's nothing to watch: stay quiet.
  if (!tailscaleEnabled(env)) return { checks: [], alerts: [] };
  const nowIso = new Date().toISOString();
  const alerts: string[] = [];
  const known = new Map(
    (await env.DB.prepare('SELECT * FROM nodes').all<NodeRow>()).results.map((r) => [r.name, r] as const)
  );

  // If the Tailscale API itself can't be read, say so once.
  let nodes: YtdlpNode[] = [];
  let apiProblem: string | null = null;
  try {
    nodes = await tailscaleNodes(env);
  } catch (e) {
    apiProblem = e instanceof Error ? e.message : String(e);
  }
  {
    const api: YtdlpNode = { name: TAILSCALE_API, url: env.TAILSCALE_API_BASE || 'https://api.tailscale.com', source: 'static', online: true };
    const msg = await record(env, known.get(TAILSCALE_API), api, apiProblem ? { node: api, ok: false, reason: apiProblem } : { node: api, ok: true, health: { ok: true } }, nowIso, {
      down: (r) => `⚠️ Can't read your Tailscale machine list: ${r}`,
      up: () => '✅ Tailscale machine list is readable again.',
    });
    if (msg) alerts.push(msg);
  }

  const checks = await Promise.all(nodes.map((n) => checkNode(n, env)));
  for (const check of checks) {
    const msg = await record(env, known.get(check.node.name), check.node, check, nowIso);
    if (msg) alerts.push(msg);
  }

  // Machines that left the pool (device removed, tag taken off, address deleted).
  if (!apiProblem) {
    const current = new Set(nodes.map((n) => n.name));
    for (const [name, row] of known) {
      if (name === TAILSCALE_API || current.has(name)) continue;
      await env.DB.prepare('DELETE FROM nodes WHERE name = ?').bind(name).run();
      alerts.push(`➖ ${name} left the download pool${row.status === 'up' ? ' while it was online' : ''}.`);
    }
  }

  if (alerts.length && nodes.length && !checks.some((c) => c.ok)) {
    alerts.push('🚫 No yt-dlp machine can take downloads right now.');
  }

  const chat = alertChat(env);
  if (chat && alerts.length) {
    await tg(env)
      .sendMessage(Number(chat), alerts.join('\n'))
      .catch((e: unknown) => console.error('alert failed', e instanceof Error ? e.message : e));
  }
  return { checks, alerts };
}

interface Wording {
  down: (reason: string) => string;
  up: () => string;
}

async function record(
  env: Env,
  row: NodeRow | undefined,
  node: YtdlpNode,
  check: NodeCheck,
  nowIso: string,
  words: Wording = {
    down: (r) => `⚠️ ${node.name} is down: ${r}`,
    up: () => `✅ ${node.name} is back online.`,
  }
): Promise<string | null> {
  let alert: string | null = null;
  let status: NodeRow['status'];
  let failCount: number;
  let changedAt = row?.changed_at || nowIso;
  let lastOk = row?.last_ok_at || null;
  const detail = check.ok ? describe(check).replace(/^✅ [^:]+: /, '') : check.reason;

  if (check.ok) {
    failCount = 0;
    status = 'up';
    lastOk = nowIso;
    if (!row) {
      if (node.name !== TAILSCALE_API) alert = `➕ ${node.name} joined the download pool (${detail}).`;
    } else if (row.status === 'down') {
      alert = words.up();
    }
  } else {
    failCount = (row?.fail_count || 0) + 1;
    status = failCount >= FAILS_BEFORE_ALERT ? 'down' : (row?.status ?? 'up');
    // Alert once, the moment it crosses the threshold.
    if (failCount === FAILS_BEFORE_ALERT && row?.status !== 'down') alert = words.down(check.reason);
  }
  if (status !== row?.status) changedAt = nowIso;

  await env.DB.prepare(
    `INSERT INTO nodes (name, url, status, detail, fail_count, last_ok_at, changed_at, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET url = excluded.url, status = excluded.status, detail = excluded.detail,
       fail_count = excluded.fail_count, last_ok_at = excluded.last_ok_at, changed_at = excluded.changed_at,
       checked_at = excluded.checked_at`
  )
    .bind(node.name, node.url, status, detail, failCount, lastOk, changedAt, nowIso)
    .run();
  return alert;
}

/** Text for the /nodes command: a live check of every machine. */
export async function nodesText(env: Env): Promise<string> {
  let nodes: YtdlpNode[];
  let problem = ffmpegOn(env)
    ? tailscaleSkipNote(env)
      ? `⚠️ ${tailscaleSkipNote(env)}\n`
      : ''
    : 'ffmpeg is off (FFMPEG), so your Tailscale machines aren\'t used.\n';
  try {
    nodes = await listNodes(env);
  } catch (e) {
    problem += `⚠️ ${e instanceof Error ? e.message : e}\n`;
    nodes = staticNodes(env);
  }
  if (!nodes.length) {
    return `${problem}No yt-dlp machines are in use. Add YTDLP_API_URL, or turn on FFMPEG with the Tailscale secrets (see the README).`.trim();
  }
  const checks = await Promise.all(nodes.map((n) => checkNode(n, env)));
  const up = checks.filter((c) => c.ok).length;
  return `${problem}${up} of ${checks.length} yt-dlp machines ready:\n${checks.map(describe).join('\n')}`;
}
