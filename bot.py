import logging
import os
import re

from telegram import Update
from telegram.constants import ParseMode
from telegram.ext import Application, CommandHandler, ContextTypes, MessageHandler, filters

import db
from config import ALLOWED_USER_ID, TELEGRAM_BOT_TOKEN
from downloader import DownloadError, FileTooLargeError, download_video
from platforms import DOMAIN_TO_PLATFORM, detect_platform

logging.basicConfig(
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    level=logging.INFO,
)
logging.getLogger("httpx").setLevel(logging.WARNING)
logger = logging.getLogger("tg-video-dl")

URL_RE = re.compile(r"https?://\S+")


def _authorized(update: Update) -> bool:
    return update.effective_user is not None and update.effective_user.id == ALLOWED_USER_ID


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not _authorized(update):
        return
    platforms = ", ".join(sorted(set(DOMAIN_TO_PLATFORM.values())))
    await update.message.reply_text(
        "Send me a link and I'll download the video.\n\n"
        f"Supported: {platforms}\n\n"
        "Commands:\n"
        "/stats - your download stats\n"
        "/recent - last 10 downloads"
    )


async def stats(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not _authorized(update):
        return
    s = db.get_stats(update.effective_user.id)
    mb = s["total_bytes"] / (1024 * 1024)
    lines = [
        f"Downloaded: {s['total_success']} (failed: {s['total_failed']})",
        f"Total size: {mb:.1f} MB",
    ]
    if s["by_platform"]:
        lines.append("")
        lines.append("By platform:")
        for platform, count in s["by_platform"].items():
            lines.append(f"  {platform or 'unknown'}: {count}")
    await update.message.reply_text("\n".join(lines))


async def recent(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not _authorized(update):
        return
    rows = db.list_recent(update.effective_user.id, limit=10)
    if not rows:
        await update.message.reply_text("No downloads yet.")
        return
    lines = []
    for r in rows:
        title = r["title"] or "(untitled)"
        lines.append(f"[{r['platform']}] {title}\n{r['source_url']}")
    await update.message.reply_text("\n\n".join(lines), disable_web_page_preview=True)


async def handle_message(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not _authorized(update):
        return

    text = update.message.text or ""
    match = URL_RE.search(text)
    if not match:
        await update.message.reply_text("Send me a link to a video (Twitter/X, TikTok, Instagram, YouTube).")
        return

    url = match.group(0)
    platform = detect_platform(url)
    if platform is None:
        await update.message.reply_text(
            "Unsupported link. Supported: " + ", ".join(sorted(set(DOMAIN_TO_PLATFORM.values())))
        )
        return

    status_msg = await update.message.reply_text(f"Downloading from {platform}...")

    user_id = update.effective_user.id
    chat_id = update.effective_chat.id

    try:
        meta = await download_video(url)
    except FileTooLargeError as e:
        mb = e.filesize_bytes / (1024 * 1024)
        db.insert_video(
            telegram_user_id=user_id,
            chat_id=chat_id,
            source_url=url,
            platform=platform,
            status="failed",
            error_message=f"file too large: {mb:.1f}MB",
        )
        await status_msg.edit_text(f"Video is {mb:.1f}MB, exceeds the upload limit. Skipped.")
        return
    except DownloadError as e:
        db.insert_video(
            telegram_user_id=user_id,
            chat_id=chat_id,
            source_url=url,
            platform=platform,
            status="failed",
            error_message=str(e),
        )
        await status_msg.edit_text(f"Download failed: {e}")
        return
    except Exception:
        logger.exception("Unexpected error downloading %s", url)
        db.insert_video(
            telegram_user_id=user_id,
            chat_id=chat_id,
            source_url=url,
            platform=platform,
            status="failed",
            error_message="unexpected error",
        )
        await status_msg.edit_text("Download failed due to an unexpected error.")
        return

    filepath = meta["filepath"]
    try:
        await status_msg.edit_text("Uploading to Telegram...")
        with open(filepath, "rb") as f:
            sent = await update.message.reply_video(
                video=f,
                caption=meta["title"] or None,
                duration=meta["duration_seconds"] or 0,
                supports_streaming=True,
            )
        file_id = sent.video.file_id if sent.video else None

        db.insert_video(
            telegram_user_id=user_id,
            chat_id=chat_id,
            source_url=url,
            platform=platform,
            status="success",
            title=meta["title"],
            uploader=meta["uploader"],
            duration_seconds=meta["duration_seconds"],
            filesize_bytes=meta["filesize_bytes"],
            resolution=meta["resolution"],
            upload_date=meta["upload_date"],
            telegram_file_id=file_id,
        )
        await status_msg.delete()
    except Exception:
        logger.exception("Failed to send video for %s", url)
        db.insert_video(
            telegram_user_id=user_id,
            chat_id=chat_id,
            source_url=url,
            platform=platform,
            status="failed",
            error_message="failed to upload to telegram",
            title=meta["title"],
            filesize_bytes=meta["filesize_bytes"],
        )
        await status_msg.edit_text("Downloaded but failed to send to Telegram.")
    finally:
        if os.path.exists(filepath):
            os.remove(filepath)


def main():
    db.init_db()
    app = Application.builder().token(TELEGRAM_BOT_TOKEN).build()

    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("help", start))
    app.add_handler(CommandHandler("stats", stats))
    app.add_handler(CommandHandler("recent", recent))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, handle_message))

    logger.info("Bot starting (long polling)...")
    app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
