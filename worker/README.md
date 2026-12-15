# tg-video-dl on Cloudflare (Worker + R2)

The same bot as the Python version in the repo root, rebuilt to run on Cloudflare with no
server for the bot itself. Paste a Twitter/X, Instagram, TikTok or YouTube link in your chat
with the bot (or in a channel it's in), and it:

1. downloads the video through an extractor service (cobalt, with the yt-dlp service in
   [`../extractor`](../extractor) as a fallback),
2. saves it to your **R2** bucket (`media/<platform>/<YYYY-MM>/<post id>.mp4`),
3. logs it in **D1** (same `videos` table as `db.py`, plus `r2_key`),
4. sends it back to Telegram: files up to 50 MB arrive as a normal video; bigger ones come as
   **Watch** / **Download** buttons that stream from R2 through the Worker (signed links,
   valid 7 days). `/recent` gives fresh links any time.

Sending the same link again re-sends your saved copy instantly instead of downloading it again.

```
Telegram ──webhook──▶ Worker ──queue──▶ Worker (consumer) ──▶ cobalt / yt-dlp service
                         ▲                     │
                         │                     ├──▶ R2  (the files)
   Watch/Download ◀──────┘ /f/<key>?sig=…      ├──▶ D1  (metadata, /stats, /recent)
                                               └──▶ Telegram sendVideo / link
```

## Why an extractor service?

Workers run JavaScript only, so they can't run yt-dlp or ffmpeg. The Worker asks a small
service for the media instead:

- **cobalt** (recommended, primary): an open-source downloader API that handles Twitter/X,
  Instagram, TikTok and YouTube. Run your own copy with an API key; the public cobalt.tools
  instance is not meant for bots.
- **yt-dlp service** (fallback, [`../extractor`](../extractor)): your existing yt-dlp approach
  from `downloader.py`, wrapped in a tiny HTTP API. Useful when cobalt can't get a post, or
  when you need cookies for Instagram.

Both run from the included `extractor/docker-compose.yml` on any always-on machine. The
cheapest setup is your own computer or a Raspberry Pi with a free **Cloudflare Tunnel** in
front of it; a home internet connection also gets blocked by Instagram and TikTok far less
than cloud servers do. A small VPS works too. If you're on Workers Paid ($5/month), the
yt-dlp service can also run on Cloudflare Containers.

## What it costs

The Worker, R2, D1 and Queues all fit Cloudflare's free tier for personal use (R2: 10 GB
stored free and no download fees; Queues: 10,000 operations a day, about 3 per link).

One thing to watch: the free Workers plan allows 10 ms of CPU per run. Copying a file is
mostly waiting on the network, which doesn't count, so normal clips are fine. If very large
files fail with "exceeded CPU" in `wrangler tail`, the Workers Paid plan ($5/month) lifts that
limit.

## Setup

### 1. Telegram bot

You already have this if you've run the Python bot:

- `TELEGRAM_BOT_TOKEN` from @BotFather (`/newbot`).
- `ALLOWED_USER_ID`: your numeric Telegram user ID (send `/id` to the bot after deploying, or
  ask @userinfobot). Several IDs can be comma-separated.
- To use it in a **channel**: add the bot to the channel as an admin, post `/id` there, and put
  the channel's chat ID (starts with `-100`) in `ALLOWED_CHAT_IDS` in `wrangler.toml`.

**Note:** once the webhook is set, Telegram stops delivering updates to long polling, so stop
the Python bot (`bot.py`) when you switch to the Worker. To go back, run
`curl "https://api.telegram.org/bot<token>/deleteWebhook"` and start `bot.py` again.

### 2. Extractors

```bash
cd extractor
cp keys.json.example keys.json
node -e "console.log(crypto.randomUUID())"   # paste this UUID as the key in keys.json -> COBALT_API_KEY
echo "YTDLP_API_KEY=$(openssl rand -hex 24)" > .env   # -> YTDLP_API_KEY
# edit docker-compose.yml: set API_URL to the public HTTPS URL cobalt will have
docker compose up -d --build
```

Expose both over HTTPS. With a Cloudflare Tunnel (free, no open ports):

```bash
cloudflared tunnel login
cloudflared tunnel create tgvdl
cloudflared tunnel route dns tgvdl cobalt.yourdomain.com
cloudflared tunnel route dns tgvdl ytdlp.yourdomain.com
# ~/.cloudflared/config.yml ingress: cobalt.yourdomain.com -> http://localhost:9000,
#                                    ytdlp.yourdomain.com  -> http://localhost:8080
cloudflared tunnel run tgvdl
```

Check them:

```bash
curl -s -X POST https://cobalt.yourdomain.com/ -H "Accept: application/json" -H "Content-Type: application/json" \
  -H "Authorization: Api-Key <COBALT_API_KEY>" -d '{"url":"https://x.com/<user>/status/<id>"}'
curl -s https://ytdlp.yourdomain.com/health
```

### 3a. Deploy with GitHub Actions (recommended)

`.github/workflows/deploy-worker.yml` runs the tests on every pull request, and on every push
to `master` it creates the R2 bucket, D1 database and queue if they're missing, deploys the
Worker, uploads its secrets and points the Telegram webhook at it.

Repository secrets it reads (Settings → Secrets and variables → Actions):

| Secret | Required | What it is |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | same as the Python bot |
| `ALLOWED_USER_ID` | yes | same as the Python bot |
| `CLOUDFLARE_API_TOKEN` | yes | Cloudflare dashboard → My Profile → API Tokens → Create, using the **Edit Cloudflare Workers** template, then add **D1: Edit** and **Queues: Edit** |
| `CLOUDFLARE_ACCOUNT_ID` | yes | shown on the Workers & Pages overview page |
| `COBALT_API_URL` | yes* | e.g. `https://cobalt.yourdomain.com/` |
| `COBALT_API_KEY` | yes* | the UUID from `keys.json` |
| `YTDLP_API_URL` | optional | e.g. `https://ytdlp.yourdomain.com` |
| `YTDLP_API_KEY` | optional | the key in `extractor/.env` |

\* At least one extractor (cobalt or yt-dlp) is needed. If your existing secrets use other
names, either rename them or change the names in the workflow's "Upload Worker secrets" step.

Then run the workflow (Actions → Deploy Cloudflare Worker → Run workflow) or push to `master`.

### 3b. Deploy from your computer

```bash
cd worker
npm install
npx wrangler login
npm run setup            # creates R2 bucket, D1 database, queue; applies migrations
npx wrangler deploy      # prints https://tg-video-dl.<you>.workers.dev
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put ALLOWED_USER_ID
npx wrangler secret put COBALT_API_URL
npx wrangler secret put COBALT_API_KEY
# optional: YTDLP_API_URL, YTDLP_API_KEY
curl -X POST -H "X-Setup-Key: <TELEGRAM_BOT_TOKEN>" https://tg-video-dl.<you>.workers.dev/setup-webhook
```

`/setup-webhook` registers `https://…/telegram` with Telegram, with a secret token derived
from your bot token, so the Worker ignores requests that don't come from Telegram.

### 4. Use it

Send the bot a link. Commands: `/recent` (last 10 with fresh links), `/stats`, `/id`, `/help`.
Logs: `npx wrangler tail`.

## Settings (`wrangler.toml` `[vars]`)

| Var | Default | |
|---|---|---|
| `EXTRACTORS` | `cobalt,ytdlp` | order to try them in |
| `VIDEO_QUALITY` | `1080` | max height |
| `MAX_FILESIZE_MB` | `500` | biggest file kept in R2 |
| `LINK_TTL_DAYS` | `7` | how long Watch/Download links work |
| `ALLOWED_CHAT_IDS` | empty | channel/group IDs whose posts are processed |

Optional secrets: `WEBHOOK_SECRET` and `LINK_SECRET` (otherwise derived from the bot token;
rotating the bot token invalidates old links), `PUBLIC_BASE_URL` (if you put the Worker on a
custom domain).

## Development

```bash
cd worker
npm install
npm test                  # unit tests
node test/e2e/run.mjs     # end-to-end: real wrangler dev with local R2/D1/Queues, mocked Telegram + cobalt
cp .dev.vars.example .dev.vars && npx wrangler dev
```

Only download content you have the right to keep, for personal use, within each platform's
terms.
