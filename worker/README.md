# tg-video-dl on Cloudflare (Worker + R2)

The same bot as the Python version in the repo root, rebuilt to run entirely on Cloudflare,
with no server of your own. Paste a Twitter/X, Instagram, TikTok or YouTube link in your chat
with the bot (or in a channel it's in), and it:

1. downloads the video with **yt-dlp running on Cloudflare Containers** (the image in
   [`../extractor`](../extractor), your `downloader.py` approach behind a small HTTP API),
2. saves it to your **R2** bucket (`media/<platform>/<YYYY-MM>/<post id>.mp4`),
3. logs it in **D1** (same `videos` table as `db.py`, plus `r2_key`),
4. sends it back to Telegram: files up to 50 MB arrive as a normal video; bigger ones come as
   **Watch** / **Download** buttons that stream from R2 through the Worker (signed links,
   valid 7 days). `/recent` gives fresh links any time.

Sending the same link again re-sends your saved copy instantly instead of downloading it again.

```
Telegram ──webhook──▶ Worker ──queue──▶ Worker (consumer) ──▶ YtdlpContainer (Durable Object)
                         ▲                     │                   └─▶ container: yt-dlp + ffmpeg
                         │                     ├──▶ R2  (the files, streamed straight from the container)
   Watch/Download ◀──────┘ /f/<key>?sig=…      ├──▶ D1  (metadata, /stats, /recent)
                                               └──▶ Telegram sendVideo / link
```

## How yt-dlp runs on Cloudflare

A Worker only runs JavaScript, so yt-dlp (Python) and ffmpeg run in a **Cloudflare Container**
next to it:

- `wrangler deploy` builds [`../extractor/Dockerfile`](../extractor/Dockerfile) (Python,
  yt-dlp, ffmpeg, and Deno, which yt-dlp needs for YouTube) and pushes it to Cloudflare.
- The queue consumer asks the `YtdlpContainer` Durable Object
  ([`src/container.js`](src/container.js)) for a download. It starts the container if it's
  asleep (a few seconds), waits until it answers, and forwards the request.
- yt-dlp downloads into the container's temporary disk, and the file streams back through the
  Worker into R2. The container deletes its copy right away and goes to sleep after 10 idle
  minutes.
- The container is only reachable through the Worker, and it checks a key derived from your
  bot token as well.

**Fallbacks.** `EXTRACTORS = "container,cobalt,ytdlp"` tries the container first. If you also
set `COBALT_API_URL`/`COBALT_API_KEY` (your own [cobalt](https://github.com/imputnet/cobalt)
instance) or `YTDLP_API_URL`/`YTDLP_API_KEY` (this same image on another machine, see
`../extractor/docker-compose.yml`), they're tried when the container can't get a post.

**Logins and blocks.** Instagram, TikTok and YouTube sometimes refuse downloads from cloud
data centres, Cloudflare's included, or ask for a login. If that happens, export cookies for
that site from your browser in Netscape `cookies.txt` format (e.g. with the "Get cookies.txt
LOCALLY" extension) and save the text as the `YTDLP_COOKIES` secret (it must stay under
16 KB, so export one site only). Use a spare account, since the cookies log yt-dlp in as you.
The other option is the home fallback: run `../extractor/docker-compose.yml` on a computer at
home behind a Cloudflare Tunnel and set `YTDLP_API_URL`.

## What it costs

Containers need the **Workers Paid plan ($5/month)**. That plan includes, each month,
25 GiB-hours of memory, 375 vCPU-minutes and 1 TB of egress for containers. The default
`basic` instance (1 GiB, 1/4 vCPU) running for 10 minutes per batch of links uses about
0.17 GiB-hours and 2.5 vCPU-minutes, so 150 sessions a month or so stay inside what's
included. Set `CONTAINER_INSTANCE = "lite"` (256 MiB) to stretch that further, if your videos
are small. The paid plan also removes the 10 ms CPU limit on the Worker.

R2 (10 GB stored free, no download fees), D1 and Queues (about 3 operations per link) fit
inside what's included for personal use.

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

### 2. Cloudflare account

- Upgrade to **Workers Paid** (Workers & Pages → Plans). Containers need it.
- Create an API token: My Profile → API Tokens → Create Token → **Edit Cloudflare Workers**
  template, then add **D1: Edit**, **Queues: Edit** and, if it's listed, **Containers: Edit**.
- Note your **Account ID** (Workers & Pages overview page).

### 3. Optional: an extractor outside Cloudflare

Skip this unless the container gets blocked for the sites you use (see "Logins and blocks").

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

### 4a. Deploy with GitHub Actions (recommended)

`.github/workflows/deploy-worker.yml` runs the tests and builds the yt-dlp image on every pull
request. On every push to `master` it creates the R2 bucket, D1 database and queue if they're
missing, deploys the Worker and its container, uploads the secrets and points the Telegram
webhook at it.

Repository secrets it reads (Settings → Secrets and variables → Actions):

| Secret | Required | What it is |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | same as the Python bot |
| `ALLOWED_USER_ID` | yes | same as the Python bot |
| `CLOUDFLARE_API_TOKEN` | yes | the token from step 2 |
| `CLOUDFLARE_ACCOUNT_ID` | yes | from step 2 |
| `YTDLP_COOKIES` | optional | `cookies.txt` text for sites that need a login |
| `COBALT_API_URL`, `COBALT_API_KEY` | optional | fallback, step 3 |
| `YTDLP_API_URL`, `YTDLP_API_KEY` | optional | fallback, step 3 |

Then run the workflow (Actions → Deploy Cloudflare Worker → Run workflow) or push to `master`.

### 4b. Deploy from your computer

Needs Docker running, because `wrangler deploy` builds the container image.

```bash
cd worker
npm install
npx wrangler login
npm run setup            # creates R2 bucket, D1 database, queue; applies migrations
npx wrangler deploy      # prints https://tg-video-dl.<you>.workers.dev
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put ALLOWED_USER_ID
# optional: YTDLP_COOKIES, COBALT_API_URL, COBALT_API_KEY, YTDLP_API_URL, YTDLP_API_KEY
curl -X POST -H "X-Setup-Key: <TELEGRAM_BOT_TOKEN>" https://tg-video-dl.<you>.workers.dev/setup-webhook
```

`/setup-webhook` registers `https://…/telegram` with Telegram, with a secret token derived
from your bot token, so the Worker ignores requests that don't come from Telegram.

### 5. Use it

Send the bot a link. Commands: `/recent` (last 10 with fresh links), `/stats`, `/id`, `/help`.
Logs: `npx wrangler tail`. The first link after a quiet spell takes a few seconds longer while
the container starts.

## Settings (`wrangler.toml` `[vars]`)

| Var | Default | |
|---|---|---|
| `EXTRACTORS` | `container,cobalt,ytdlp` | order to try them in |
| `CONTAINER_INSTANCE` | `basic` | `lite`, `basic`, `standard-1` … |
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
npm test                              # unit tests
node test/e2e/run.mjs                 # end-to-end: wrangler dev with local R2/D1/Queues, mocked Telegram + cobalt
node test/e2e/run.mjs --container     # same, plus the container run locally in Docker (yt-dlp stubbed)
cp .dev.vars.example .dev.vars && npx wrangler dev
```

Only download content you have the right to keep, for personal use, within each platform's
terms.
