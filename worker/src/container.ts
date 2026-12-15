// Runs the yt-dlp service (../extractor) on Cloudflare Containers, next to the Worker.
// The queue consumer calls this Durable Object, which starts the container if needed,
// waits until it answers, then forwards the download request. The file streams back
// through the Worker into R2, so nothing is stored in the container after a request.

import { DurableObject } from 'cloudflare:workers';
import { sha256Hex } from './storage.ts';
import type { Env } from './types.ts';

const PORT = 8080;
const IDLE_MS = 10 * 60 * 1000; // stop the container 10 minutes after the last download
const READY_TIMEOUT_MS = 90 * 1000;
const INSTANCE_TYPES = ['lite', 'basic', 'standard-1', 'standard-2', 'standard-3', 'standard-4'] as const;
type InstanceType = (typeof INSTANCE_TYPES)[number];
const instanceType = (s?: string): InstanceType =>
  INSTANCE_TYPES.find((t) => t === s) ?? 'basic';

export async function containerKey(env: Env): Promise<string> {
  return (await sha256Hex(`ytdlp-container:${env.TELEGRAM_BOT_TOKEN}`)).slice(0, 40);
}

export class YtdlpContainer extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The idle timer is per running instance; set it again if we woke up with one running.
    if (ctx.container?.running) ctx.container.setInactivityTimeout(IDLE_MS);
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return Response.json({ error: 'container binding is not configured' }, { status: 500 });
    try {
      await this.ensureRunning();
    } catch (err) {
      console.error('container start failed', err instanceof Error ? err.stack : err);
      return Response.json({ error: 'the yt-dlp container did not start' }, { status: 503 });
    }
    const url = new URL(request.url);
    return container.getTcpPort(PORT).fetch(`http://container${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    });
  }

  async ensureRunning(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error('container binding is not configured');
    if (!container.running) {
      const env: Record<string, string> = { PORT: String(PORT), API_KEY: await containerKey(this.env), MAX_FILESIZE_MB: this.env.MAX_FILESIZE_MB || '500' };
      if (this.env.YTDLP_COOKIES) env.COOKIES_TXT = this.env.YTDLP_COOKIES;
      container.start({
        image: container.images.base,
        instance: instanceType(this.env.CONTAINER_INSTANCE),
        enableInternet: true,
        env,
      });
      container.setInactivityTimeout(IDLE_MS);
      // Log a crash; the next request will start a fresh container.
      container.monitor().catch((e: unknown) => console.error('yt-dlp container exited', e instanceof Error ? e.message : e));
    }
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      try {
        const res = await container.getTcpPort(PORT).fetch('http://container/health');
        if (res.ok) return;
        lastErr = new Error(`health returned ${res.status}`);
      } catch (e) {
        lastErr = e;
      }
      if (!container.running) throw new Error('container stopped while starting');
      await new Promise((r) => setTimeout(r, 500));
    }
    throw lastErr || new Error('container did not become ready');
  }
}
