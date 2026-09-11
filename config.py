import os

from dotenv import load_dotenv

load_dotenv()

TELEGRAM_BOT_TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
ALLOWED_USER_ID = int(os.environ["ALLOWED_USER_ID"])

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DOWNLOAD_DIR = os.environ.get("DOWNLOAD_DIR", os.path.join(BASE_DIR, "downloads"))
DB_PATH = os.environ.get("DB_PATH", os.path.join(BASE_DIR, "videos.db"))

# Telegram's default Bot API upload cap for bots is 50MB.
MAX_FILESIZE_MB = int(os.environ.get("MAX_FILESIZE_MB", "50"))
MAX_FILESIZE_BYTES = MAX_FILESIZE_MB * 1024 * 1024

os.makedirs(DOWNLOAD_DIR, exist_ok=True)
