# tg-video-dl on Cloudflare (Worker + R2)

The same bot as the Python version in the repo root, rebuilt around Cloudflare. Paste a
Twitter/X, Instagram, TikTok or YouTube link in your chat with the bot (or in a channel it's
in), and it:

1. downloads the video with **yt-dlp** (the small HTTP service in [`../extractor`](../extractor),
   your `downloader.py` approach behind an API),
2. saves it to your **R2** bucket (`media/<platform>/<YYYY-MM>/<post id>.mp4`),
3. logs it in **D1** (same `videos` table as `db.py`, plus `r2_key`),
4. sends it back to Telegram: files up to 50 MB arrive as a normal video; bigger ones come as
   **Watch** / **Download** buttons that stream from R2 through the Worker (signed links,
   valid 7 days). `/recent` gives fresh links any time.

Sending the same link again re-sends your saved copy instantly instead of downloading it again.

```
Telegram ──webhook──▶ Worker ──queue──▶ Worker (consumer) ──▶ yt-dlp service (your machine,
                         ▲                     │                 a free host, or Cloudflare Containers)
                         │                     ├──▶ R2  (the files, streamed straight from yt-dlp)
   Watch/Download ◀──────┘ /f/<key>?sig=…      ├──▶ D1  (metadata, /stats, /recent)
                                               └──▶ Telegram sendVideo / link
```

## Where yt-dlp runs

A Worker only runs JavaScript, so yt-dlp (Python) and ffmpeg run as a separate service. The
Worker, R2, D1 and Queues all fit Cloudflare's **free plan**; only the yt-dlp part needs a
choice:

| Option | Cost | Good | Not so good |
|---|---|---|---|
| **A. Your own computer or Raspberry Pi** (default) | free | Instagram and TikTok block home internet less often than data centres | The machine has to stay on |
| **B. Render's free plan** | free | Nothing to keep running at home | Data-centre IP; sleeps when idle, so the first link after a quiet spell waits about a minute |
| **C. Cloudflare Containers** | Workers Paid, $5/month | Everything on Cloudflare, starts on demand | Costs money; data-centre IP |
| **D. Several machines on Tailscale** | free | Random pick among the ones online, failover, alerts when one drops | Each machine needs Tailscale and the service |

The bot downloads with yt-dlp (`EXTRACTORS = "ytdlp,cobalt"`, the default in `wrangler.toml`).
Your own cobalt instance is an optional backup, used only with the cobalt switch on; see
"Optional: cobalt as a backup" below.

A, B and D use the same yt-dlp service (`../extractor`). A and B use the same settings, with the `YTDLP_API_URL` and `YTDLP_API_KEY` secrets pointing at your yt-dlp service. C is a
switch, see "Option C" below. You can mix them: put the free service in `YTDLP_API_URL` as a
fallback for the container, for example.

**Logins.** Instagram, TikTok and YouTube sometimes ask for a login. Export cookies for that
site from your browser in Netscape `cookies.txt` format (e.g. with the "Get cookies.txt
LOCALLY" extension) and give them to yt-dlp: next to `docker-compose.yml` for A (see the
comments there), as a Render secret file named `cookies.txt` for B (then add the environment variable
`COOKIES_FILE` = `/etc/secrets/cookies.txt`), or as the `YTDLP_COOKIES` secret for C (under 16 KB,
so export one site only). Use a spare account, since the cookies log yt-dlp in as you.

## What it costs

**Free setup (A or B): nothing.** R2 keeps 10 GB free with no download fees, and D1 and
Queues (about 3 operations per link) stay well inside the free daily limits for personal use.
On the free plan the Worker gets 10 ms of CPU per request; the downloads stream straight
from yt-dlp into R2 without passing through the Worker's code, so that's enough.

**Option C:** the Workers Paid plan ($5/month) includes 25 GiB-hours of memory, 375
vCPU-minutes and 1 TB of egress for containers each month. The default `basic` instance (1 GiB,
1/4 vCPU) running for 10 minutes per batch of links uses about 0.17 GiB-hours and 2.5
vCPU-minutes, so 150 sessions a month or so stay inside what's included. `CONTAINER_INSTANCE
= "lite"` (256 MiB) stretches that further if your videos are small.

## Setup

### 1. Telegram bot

You already have this if you've run the Python bot:

- `TELEGRAM_BOT_TOKEN` from @BotFather (`/newbot`).
- `ALLOWED_USER_ID`: your numeric Telegram user ID (send `/id` to the bot after deploying, or
  ask @userinfobot). Several IDs can be comma-separated.
- To use it in a **channel**: add the bot to the channel as an admin, post `/id` there, and put
  the channel's chat ID (starts with `-100`) in `ALLOWED_CHAT_IDS` in `wrangler.toml`.
- For **inline sharing** (`@yourbot cat` in any chat), turn on inline mode: in @BotFather send
  `/setinline`, pick your bot and type a placeholder such as `Search your saved videos`.

**Note:** once the webhook is set, Telegram stops delivering updates to long polling, so stop
the Python bot (`bot.py`) when you switch to the Worker. To go back, run
`curl "https://api.telegram.org/bot<token>/deleteWebhook"` and start `bot.py` again.

### 2. Cloudflare account

- The free plan is enough unless you pick option C (then upgrade to **Workers Paid** under
  Workers & Pages → Plans).
- Create an API token: My Profile → API Tokens → Create Token → **Edit Cloudflare Workers**
  template, then add **D1: Edit**, **Queues: Edit** and, for option C, **Containers: Edit**.
- Note your **Account ID** (Workers & Pages overview page).
- Turn on **R2** once: R2 Object Storage in the dashboard → complete the checkout that adds an
  R2 subscription. Cloudflare needs this even on the free plan and will likely ask for a card;
  the first 10 GB a month cost nothing, and `/storage` plus `KEEP_DAYS` keep you inside that.

### 3. Run yt-dlp for free

Make a key for the service first and keep it; it becomes the `YTDLP_API_KEY` secret:

```bash
openssl rand -hex 24
```

#### Option A: your own computer or Raspberry Pi

Needs Docker. From the repo:

```bash
cd extractor
cp .env.example .env        # put the key in YTDLP_API_KEY
docker compose up -d --build
curl -s localhost:8080/health   # {"ok": true}
```

The image is Debian slim with a full ffmpeg (BtbN's shared build, so ffmpeg and ffprobe
share one copy of the codecs) and Deno, the JavaScript runtime yt-dlp needs for YouTube.
It's built in stages with BuildKit, so it carries no build tools, and it fetches the newest
yt-dlp every time it starts. `docker compose restart` updates it right away.

The Worker needs an HTTPS address for it. Pick one:

- **Cloudflare Tunnel** (if you have a domain on Cloudflare): Zero Trust → Networks →
  Tunnels → create a tunnel (Cloudflared), copy its token into `TUNNEL_TOKEN` in `.env`, and add
  a public hostname such as `ytdlp.yourdomain.com` pointing at `http://ytdlp:8080`. Then
  `docker compose --profile tunnel up -d`. `YTDLP_API_URL` is `https://ytdlp.yourdomain.com`.
  Cloudflare gives up on a request after 100 seconds; if long videos fail with HTTP 524, lower
  `VIDEO_QUALITY` or use Tailscale instead.
- **Tailscale Funnel** (no domain needed): install Tailscale on the same machine, sign in,
  then `tailscale funnel --bg 8080` and approve Funnel when it asks. It prints an address like
  `https://yourpc.your-tailnet.ts.net`; that's `YTDLP_API_URL`.

Check it from anywhere: `curl -s https://<your address>/health`.

#### Option B: Render's free plan

1. Sign up at render.com (no card needed) and choose **New → Blueprint**, then pick this
   repository. It reads [`../render.yaml`](../render.yaml) and builds `extractor/` on the free
   plan, with a random `API_KEY`.
2. When it's live, copy the service URL (`https://tg-video-dl-ytdlp-….onrender.com`) into
   `YTDLP_API_URL`, and the `API_KEY` value from the service's Environment page into
   `YTDLP_API_KEY` (use that instead of the key you made above).

Render's free plan puts a service to sleep after 15 minutes without requests, and waking it
takes about a minute. The Worker doesn't keep it awake. When a link finds it asleep, the
Worker asks it to wake, tells you in the chat, and puts the link back on the queue; it tries
again every 30 seconds (`WAKE_RETRIES`, `WAKE_RETRY_SECONDS`) and the last try waits up to 90
seconds. Each wake starts a fresh copy of the service, which fetches the newest yt-dlp first.
Render's paid instances never sleep. Check Render's current limits on render.com.

#### Option D: several of your machines on Tailscale

Use any mix of your own computers; each link goes to a random one that's online and passes
its requirements check, and if the download fails there, the next one tries. Every 5 minutes
the Worker checks your Tailscale machines (not Render, so it can sleep) and posts to your Telegram channel when one goes down, comes back
or joins. `/nodes` in the bot shows the same check right away.

On each machine (Linux, macOS or Windows with WSL):

```bash
# Docker: cd extractor && cp .env.example .env && docker compose up -d --build
# or without Docker (needs Python 3.10+, ffmpeg, and for YouTube deno, node 22+ or QuickJS):
cd extractor
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
API_KEY=<the key from above> NODE_NAME=$(hostname) python3 server.py
```

The service updates yt-dlp from PyPI each time it starts and checks again daily, restarting
itself when no download is running (`YTDLP_AUTO_UPDATE=0` stops this, `YTDLP_NIGHTLY=1`
follows yt-dlp's nightly builds). Without Docker, run it in a virtual environment so it can
update itself. Every machine uses the same key (`YTDLP_API_KEY`). Downloads go to `~/tmp/tg-video-dl` and are
deleted once sent to R2 (`DOWNLOAD_DIR` changes the folder). `GET /health` with the key lists
what the machine has: yt-dlp and ffmpeg versions, a JavaScript runtime, free disk space, and
anything missing. A machine that's missing ffmpeg or has under 1 GB free (`MIN_FREE_MB`) gets
no downloads.

Your Tailscale machines are only used with the **ffmpeg switch** on: set the repository
variable `FFMPEG` to `on` (or `FFMPEG = "on"` in `wrangler.toml`). Then the Worker reads which
machines are online and adds them to the pool next to `YTDLP_API_URL`. With the switch on but no
Tailscale key set, it skips them and a failed download tells you why; the 5-minute check and
its alerts stay quiet. With the switch off, `/nodes` says so.

Then put it on Tailscale and switch on Funnel:

```bash
sudo tailscale up --advertise-tags=tag:ytdlp
sudo tailscale funnel --bg 8080
```

In the Tailscale admin console:

1. **Access controls**: let yourself own the tag, e.g. `"tagOwners": {"tag:ytdlp": ["autogroup:admin"]}`,
   and allow Funnel for it (the `funnel` node attribute; the admin console offers to add it the
   first time you run `tailscale funnel`).
2. **Settings → OAuth clients**: create a client with only the **Devices: Core (read)** scope
   (`devices:core:read`). Put its ID and secret in the `TAILSCALE_OAUTH_CLIENT_ID` and
   `TAILSCALE_OAUTH_CLIENT_SECRET` secrets. The Worker only reads the device list with it.

To use machines by name instead of by tag, set `TAILSCALE_HOSTS` (e.g. `laptop,desktop`).
A Render service or any other fixed address can join the pool too: list it in `YTDLP_API_URL`,
comma-separated.

Alerts go to `ALERT_CHAT_ID`, else the first `ALLOWED_CHAT_IDS` entry, else to you. A machine
counts as down after two failed checks in a row, so a short blip doesn't alert. Funnel is
in beta and has bandwidth limits; a machine with a slow upload makes long videos slow.

#### Optional: cobalt as a backup

[cobalt](https://github.com/imputnet/cobalt) is off unless you set the repository variable
`COBALT` to `on` (or `COBALT = "on"` in `wrangler.toml`); then it's tried when yt-dlp can't get a
post. It's a Node server that
uses ffmpeg, so it can't run inside a Worker; run it at home next to yt-dlp, on a free Docker
host, or on Cloudflare Containers (Workers Paid). Only the bot calls it, so an API key is all
the protection it needs ([cobalt's guide](https://github.com/imputnet/cobalt/blob/main/docs/protect-an-instance.md)):

```bash
cd extractor
cp keys.json.example keys.json
node -e "console.log(crypto.randomUUID())"   # put this UUID in keys.json -> COBALT_API_KEY
# set COBALT_PUBLIC_URL in .env to the HTTPS address cobalt will have (ending in /)
docker compose --profile cobalt up -d
```

`docker-compose.yml` already sets `API_AUTH_REQUIRED=1`, so cobalt refuses every request
without a key from `keys.json`. Each key can also limit `allowedServices` (e.g.
`["twitter","instagram","tiktok","youtube"]`) and its requests per minute (`limit`). Turnstile is only
needed if you open cobalt's web page to other people. Expose cobalt the same way as yt-dlp
(e.g. `cobalt.yourdomain.com` → `http://cobalt:9000` in the tunnel) and set the
`COBALT_API_URL` and `COBALT_API_KEY` secrets.

### 4a. Deploy with GitHub Actions (recommended)

`.github/workflows/deploy-worker.yml` runs the tests and builds the yt-dlp image on every pull
request. On every push to `master` it creates the R2 bucket, D1 database and both queues (jobs and
the dead-letter queue) if they're missing, applies the D1 migrations, deploys the Worker, uploads the secrets and points the Telegram webhook at it.

Repository secrets it reads (Settings → Secrets and variables → Actions):

| Secret | Required | What it is |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | same as the Python bot |
| `ALLOWED_USER_ID` | yes | same as the Python bot |
| `CLOUDFLARE_API_TOKEN` | yes | the token from step 2 |
| `CLOUDFLARE_ACCOUNT_ID` | yes | from step 2 |
| `YTDLP_API_URL`, `YTDLP_API_KEY` | yes, unless option C | your yt-dlp service, step 3 (with option D only the key is needed) |
| `TAILSCALE_OAUTH_CLIENT_ID`, `TAILSCALE_OAUTH_CLIENT_SECRET` | option D | reads which machines are online |
| `COBALT_API_URL`, `COBALT_API_KEY` | optional | cobalt backup, step 3 (also set `COBALT` to `on`) |
| `YTDLP_COOKIES` | optional, option C | `cookies.txt` text for sites that need a login |

For option C, also add the repository **variable** (Variables tab, not Secrets)
`USE_CONTAINERS` = `true`.

Then run the workflow (Actions → Deploy Cloudflare Worker → Run workflow) or push to `master`.

### 4b. Deploy from your computer

```bash
cd worker
npm install
npx wrangler login
npm run setup            # creates R2 bucket, D1 database, both queues; applies migrations
npx wrangler deploy      # free setup; prints https://tg-video-dl.<you>.workers.dev
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put ALLOWED_USER_ID
npx wrangler secret put YTDLP_API_URL
npx wrangler secret put YTDLP_API_KEY
# optional: COBALT_API_URL, COBALT_API_KEY, TAILSCALE_OAUTH_CLIENT_ID, TAILSCALE_OAUTH_CLIENT_SECRET
curl -X POST -H "X-Setup-Key: <TELEGRAM_BOT_TOKEN>" https://tg-video-dl.<you>.workers.dev/setup-webhook
```

`/setup-webhook` registers `https://…/telegram` with Telegram, with a secret token derived
from your bot token, so the Worker ignores requests that don't come from Telegram.

### 5. Use it

Send the bot a link. Commands: `/settings`, `/audio <link>` (just the sound), `/mute <link>`
(video without sound), `/find <words>` (search what you've saved), `/recent` (last 10 with
fresh links), `/failed` (links that failed, with Retry buttons), `/storage` (how full R2 is),
`/stats`, `/nodes` (which yt-dlp machines are ready), `/id`, `/help`.

#### When something fails

Every failure says why on the link's status message, with a 🔁 Retry button that puts the same
link and settings back on the queue. `/failed` lists the last 30 days' failures with a button
each. A job that keeps crashing (for example while D1 or R2 has a bad moment) is tried 4 times,
then moves to a dead-letter queue (`tg-video-dl-jobs-failed`), and the bot reports it the same
way instead of leaving the status at "Fetching".

If the same link (with the same settings) arrives again while it's still downloading, the
second message waits for the first download and gets the same file, so nothing is stored twice.

#### Storage

`/storage` shows how much of `STORAGE_LIMIT_GB` (default 10, the free allowance) is used and the
five biggest files, each with a Delete button. When R2 passes 80% you get one warning in the
alert chat. Set `KEEP_DAYS` (say `90`) to delete files older than that every night at 03:00 UTC.
When you deploy with GitHub Actions, set `KEEP_DAYS`, `STORAGE_LIMIT_GB`, `WEEKLY_SUMMARY` and
`ALERT_CHAT_ID` as repository variables (Settings → Secrets and variables → Actions →
Variables) rather than editing `wrangler.toml`.
Each saved file also has a 🗑 Delete from R2 button; it asks once before deleting. Deleting only
removes the R2 copy: the video already in your Telegram chat stays, but its Watch/Download links
stop working, and sending the link again downloads it again.

#### Sharing in any chat

With inline mode on (step 1), type `@yourbot` and a word from a title in any chat, then pick a
file; Telegram sends it straight from its own copy. Only you (ALLOWED_USER_ID) get results, and
only files Telegram already has: ones over 50 MB live in R2 only, so share their links instead.

#### Weekly summary

Every Monday at 06:00 UTC (09:00 in Nairobi) the alert chat gets what was saved that week by
platform, what failed, how full R2 is, what the cleanup deleted and any machine that's down.
`WEEKLY_SUMMARY = "off"` stops it.

#### /settings

The bot has cobalt's download settings as a menu of buttons, saved in D1 (one set per chat; a
channel uses yours until it has its own). The defaults match cobalt's usual ones:

| Setting | Choices | Default |
|---|---|---|
| Mode | auto, audio only, mute | auto |
| Quality | max, 2160 … 144 | `VIDEO_QUALITY` (1080) |
| YouTube codec | h264 + aac, av1 + opus, vp9 + opus | h264 |
| YouTube container | auto, mp4, webm, mkv | auto |
| Allow H.265 | off, on (TikTok sends it; older phones can't play it) | off |
| Twitter GIFs | turn looping videos into real GIFs | on |
| Audio format | best, mp3, ogg, wav, opus | mp3 |
| Bitrate | 320, 256, 128, 96, 64, 8 kb/s | 128 |
| Better YouTube audio | prefer the highest-bitrate track | off |
| Dub language | original, or a language YouTube has a dub in | original |
| TikTok original sound | the full song instead of the clip's audio | off |
| Subtitles | none, or a language to embed | none |
| File metadata | title and author written into the file | on |
| File names | classic, basic, pretty, nerdy (cobalt's styles) | basic |
| Send as | auto (video/audio/photo), always a file, links only | auto |

The yt-dlp service applies them with yt-dlp and ffmpeg; with `COBALT = "on"` the same choices
go to cobalt too. A file is saved once per set of settings that changes it, so switching to
720p downloads a new copy, and switching back sends the first one again. cobalt's "ask",
"share" and "copy" saving methods don't apply in Telegram; "Send as" covers the same need.
Files saved before /settings existed count as saved with the defaults.
Logs: `npx wrangler tail`. If you get "The yt-dlp service isn't answering", check that your
machine (or Render service) is up: `curl https://<your address>/health`.

### Option C: yt-dlp on Cloudflare Containers (Workers Paid)

`wrangler.toml` is the free setup. [`scripts/containers.mjs`](scripts/containers.mjs) writes a
copy, `wrangler.containers.toml`, that adds a `YtdlpContainer`
([`src/container.ts`](src/container.ts)) running the same `../extractor` image on Cloudflare,
and tries it first (`EXTRACTORS = "container,ytdlp,cobalt"`).

- GitHub Actions: set the repository variable `USE_CONTAINERS` to `true`.
- From your computer (needs Docker running, since it builds the image):
  `npm run deploy:containers`.

The queue consumer asks the container for each download. It starts the container if it's
asleep (a few seconds), and the container goes back to sleep after 10 idle minutes. It's only
reachable through the Worker and checks a key derived from your bot token as well.

## Settings (`wrangler.toml` `[vars]`)

| Var | Default | |
|---|---|---|
| `EXTRACTORS` | `ytdlp,cobalt` | order to try them in (`container` is added for option C) |
| `FFMPEG` | `off` | `on` adds your Tailscale machines to the yt-dlp pool (repository variable `FFMPEG` overrides it) |
| `COBALT` | `off` | `on` uses your cobalt instance as a backup (repository variable `COBALT` overrides it) |
| `CONTAINER_INSTANCE` | `basic` | option C only: `lite`, `basic`, `standard-1` … |
| `VIDEO_QUALITY` | `1080` | default quality in /settings |
| `MAX_FILESIZE_MB` | `500` | biggest file kept in R2 |
| `LINK_TTL_DAYS` | `7` | how long Watch/Download links work |
| `ALLOWED_CHAT_IDS` | empty | channel/group IDs whose posts are processed |
| `WAKE_RETRIES`, `WAKE_RETRY_SECONDS` | `3`, `30` | how often a link waiting for a sleeping yt-dlp service is tried again |
| `ALERT_CHAT_ID` | empty | where machine alerts, the storage warning and the weekly summary go (else the first `ALLOWED_CHAT_IDS` entry, else you) |
| `STORAGE_LIMIT_GB` | `10` | R2 space to plan for; you're warned at 80% |
| `KEEP_DAYS` | empty | delete files older than this every night; empty keeps everything |
| `WEEKLY_SUMMARY` | `on` | `off` stops the Monday summary |
| `TAILSCALE_TAG` | `tag:ytdlp` | option D: machines with this tag join the pool |
| `TAILSCALE_HOSTS` | empty | option D: use these hostnames instead of the tag |
| `TAILSCALE_NODE_URL` | `https://{name}` | option D: how to reach a machine (`{name}` is its MagicDNS name) |

Optional secrets: `WEBHOOK_SECRET` and `LINK_SECRET` (otherwise derived from the bot token;
rotating the bot token invalidates old links), `PUBLIC_BASE_URL` (if you put the Worker on a
custom domain).

## Development

The Worker is TypeScript (`src/*.ts`). Wrangler compiles it on `dev` and `deploy`, so there's
no build step. `npm run typecheck` generates the Workers runtime types
(`worker-configuration.d.ts`, not committed) and runs `tsc`; run `npm run types` once after
`npm install` so your editor sees them. The bindings and secrets are typed by hand in
[`src/types.ts`](src/types.ts), because the free and container setups have different bindings.

```bash
cd worker
npm install
npm run typecheck                     # tsc against the Workers runtime types
npm test                              # unit tests (Node runs the .ts files directly; Node 22.18 or newer)
node test/e2e/run.mjs                 # end-to-end: wrangler dev with local R2/D1/Queues, mocked Telegram, yt-dlp service, cobalt
node test/e2e/run.mjs --container     # option C: the container run locally in Docker (yt-dlp stubbed)
cp .dev.vars.example .dev.vars && npx wrangler dev
```

Only download content you have the right to keep, for personal use, within each platform's
terms.
