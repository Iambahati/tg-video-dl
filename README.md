# tg-video-dl

A single-user Telegram bot: paste a video link, it downloads via yt-dlp and sends it back to you in Telegram. Every download's metadata is logged to SQLite.

## Supported platforms

Twitter/X, TikTok, Instagram, YouTube (see `platforms.py` — add more domains there as needed, yt-dlp itself supports many more extractors).

## How it works

1. You paste a link in the chat.
2. The bot checks the domain against the allowlist, downloads the video with yt-dlp into `downloads/`.
3. It uploads the file to Telegram, then **deletes the local copy immediately** — Telegram is the only long-term storage of the file itself.
4. Metadata (title, uploader, duration, resolution, filesize, platform, source URL, Telegram `file_id`) is saved to `videos.db` so you can look things up later, including re-fetching the file via its `file_id`.

## Limits

- Telegram's Bot API caps uploads from bots at **50MB** by default (`MAX_FILESIZE_MB` in `.env`). yt-dlp is told to prefer formats under that cap; if the smallest available format is still over the limit, the download is skipped and logged as `failed`.
- Only messages from `ALLOWED_USER_ID` are processed; everyone else is silently ignored.
- Only use this against content you have the right to download — respect each platform's terms of service and copyright law.

## Setup

```bash
cp .env.example .env
# fill in TELEGRAM_BOT_TOKEN (from @BotFather) and ALLOWED_USER_ID (your Telegram user id, e.g. from @userinfobot)

python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# ffmpeg is required by yt-dlp for merging separate video/audio streams
sudo apt-get install ffmpeg   # or: brew install ffmpeg

python bot.py
```

## Docker

```bash
cp .env.example .env
docker compose up -d --build
```

The SQLite DB is persisted at `./data/videos.db` on the host.

## Commands

- Paste a link — downloads and sends the video.
- `/stats` — your total downloads, size, and breakdown by platform.
- `/recent` — your last 10 successful downloads.

## Database schema

`videos` table (see `db.py`): `id, telegram_user_id, chat_id, source_url, platform, title, uploader, duration_seconds, filesize_bytes, resolution, upload_date, telegram_file_id, status, error_message, created_at`.
