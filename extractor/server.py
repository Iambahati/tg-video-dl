"""Small yt-dlp HTTP service the Cloudflare Worker sends each link to.

GET /health
  Without the key: {"ok": true|false}. With "Authorization: Bearer <API_KEY>" it also says
  which requirements are present (yt-dlp, ffmpeg, a JavaScript runtime, free disk space in
  DOWNLOAD_DIR), so the Worker only picks machines that can actually download.

POST /download  {"url": "...", "maxHeight": 1080}
  Authorization: Bearer <API_KEY>
-> 200 with the file as the body, plus X-Filename / X-Title / X-Uploader / X-Duration /
   X-Width / X-Height / X-Upload-Date headers (URL-encoded). Errors are JSON {"error": "..."}.

Same yt-dlp approach as ../downloader.py, but streamed back over HTTP instead of uploaded
to Telegram. Files are downloaded into DOWNLOAD_DIR (default ~/tmp/tg-video-dl), streamed to
the Worker, which saves them to R2, and deleted. Runs with plain Python on any machine (see
worker/README.md, "A pool of machines on Tailscale"), in Docker, on Render, or on Cloudflare
Containers (worker/src/container.ts).
"""

import hmac
import json
import mimetypes
import os
import platform
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import metadata
from urllib.parse import quote, urlparse

# Platforms change often and yt-dlp ships fixes within days, so the service updates yt-dlp
# from PyPI every time it starts (a sleeping Render service starts on each wake), and again
# every YTDLP_UPDATE_HOURS while it runs, restarting itself when no download is in progress.
# YTDLP_AUTO_UPDATE=0 turns this off; YTDLP_NIGHTLY=1 follows yt-dlp's nightly builds.
AUTO_UPDATE = os.environ.get("YTDLP_AUTO_UPDATE", "1") != "0"
UPDATE_HOURS = float(os.environ.get("YTDLP_UPDATE_HOURS", "24"))
NIGHTLY = os.environ.get("YTDLP_NIGHTLY") == "1"


def installed_ytdlp() -> str | None:
    try:
        return metadata.version("yt-dlp")
    except metadata.PackageNotFoundError:
        return None


def update_ytdlp() -> bool:
    """Upgrades yt-dlp with pip. Returns True if a newer version was installed."""
    before = installed_ytdlp()
    cmd = [sys.executable, "-m", "pip", "install", "--quiet", "--no-cache-dir",
           "--disable-pip-version-check", "--upgrade", "yt-dlp[default]"]
    if NIGHTLY:
        cmd.insert(-1, "--pre")
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f"yt-dlp update failed ({e}); keeping {before}", flush=True)
        return False
    if r.returncode != 0:
        detail = (r.stderr or r.stdout).strip().splitlines()[-1:] or ["unknown error"]
        print(f"yt-dlp update failed ({detail[0][:200]}); keeping {before}", flush=True)
        return False
    after = installed_ytdlp()
    if after != before:
        print(f"yt-dlp updated: {before} -> {after}", flush=True)
    return after != before


if __name__ == "__main__" and AUTO_UPDATE:
    update_ytdlp()  # before the import below, so this process runs the newest version

import yt_dlp  # noqa: E402

_active = 0  # downloads in progress; the updater restarts only when this is 0
_active_lock = threading.Lock()

API_KEY = os.environ.get("API_KEY", "")
PORT = int(os.environ.get("PORT", "8080"))
MAX_FILESIZE_MB = int(os.environ.get("MAX_FILESIZE_MB", "500"))
MAX_BYTES = MAX_FILESIZE_MB * 1024 * 1024
COOKIES_FILE = os.environ.get("COOKIES_FILE")  # optional Netscape cookies.txt, helps with Instagram
DOWNLOAD_DIR = os.path.expanduser(os.environ.get("DOWNLOAD_DIR", "~/tmp/tg-video-dl"))
MIN_FREE_MB = int(os.environ.get("MIN_FREE_MB", "1024"))
NODE_NAME = os.environ.get("NODE_NAME") or socket.gethostname()

# On Cloudflare Containers the cookies arrive as text in an env var (YTDLP_COOKIES secret).
if os.environ.get("COOKIES_TXT") and not COOKIES_FILE:
    COOKIES_FILE = os.path.join(tempfile.gettempdir(), "cookies.txt")
    with open(COOKIES_FILE, "w") as f:
        f.write(os.environ["COOKIES_TXT"])

ALLOWED_DOMAINS = {
    "twitter.com", "x.com", "mobile.twitter.com", "video.twimg.com",
    "tiktok.com", "vm.tiktok.com", "vt.tiktok.com", "m.tiktok.com",
    "instagram.com", "instagr.am",
    "youtube.com", "youtu.be", "m.youtube.com",
}


def allowed(url: str) -> bool:
    try:
        p = urlparse(url)
    except ValueError:
        return False
    host = (p.hostname or "").lower().removeprefix("www.")
    return p.scheme in ("http", "https") and host in ALLOWED_DOMAINS


def download(url: str, max_height: int, workdir: str) -> dict:
    opts = {
        "outtmpl": os.path.join(workdir, "%(id)s.%(ext)s"),
        # Prefer H.264 MP4 so Telegram can play it inline, capped at max_height.
        "format": (
            f"bv*[height<={max_height}][vcodec^=avc]+ba[ext=m4a]/"
            f"b[height<={max_height}][ext=mp4]/bv*[height<={max_height}]+ba/b"
        ),
        "merge_output_format": "mp4",
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "max_filesize": MAX_BYTES,
    }
    if COOKIES_FILE and os.path.exists(COOKIES_FILE):
        opts["cookiefile"] = COOKIES_FILE
    # YouTube needs a JavaScript runtime; use whichever is installed (the image has QuickJS).
    opts["js_runtimes"] = {"deno": {}, "node": {}, "quickjs": {}}
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
        path = ydl.prepare_filename(info)
        if info.get("requested_downloads"):
            path = info["requested_downloads"][0]["filepath"]
    if not os.path.exists(path):
        raise RuntimeError("yt-dlp reported success but the file is missing")
    return {"path": path, "info": info}


def _version(cmd: list[str]) -> str | None:
    """First line of `<tool> --version`, or None if the tool isn't installed."""
    if not shutil.which(cmd[0]):
        return None
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        return (out.stdout or out.stderr).strip().splitlines()[0][:80] or "installed"
    except Exception:  # noqa: BLE001 - a broken tool counts as missing
        return None


def requirements() -> dict:
    """What this machine has for yt-dlp. `ok` means it can take downloads."""
    try:
        os.makedirs(DOWNLOAD_DIR, exist_ok=True)
        probe = tempfile.NamedTemporaryFile(dir=DOWNLOAD_DIR, delete=True)
        probe.close()
        writable = True
        free_mb = shutil.disk_usage(DOWNLOAD_DIR).free // (1024 * 1024)
    except OSError:
        writable, free_mb = False, 0
    ffmpeg = _version(["ffmpeg", "-version"])
    js = next(
        (f"{name}: {v}" for name, cmd in (("deno", ["deno", "--version"]), ("node", ["node", "--version"]),
                                           ("quickjs", ["qjs", "-h"]))
         if (v := _version(cmd))),
        None,
    )
    missing = []
    if not ffmpeg:
        missing.append("ffmpeg")
    if not writable:
        missing.append(f"a writable {DOWNLOAD_DIR}")
    elif free_mb < MIN_FREE_MB:
        missing.append(f"{MIN_FREE_MB} MB free disk (has {free_mb} MB)")
    return {
        "ok": not missing,
        "node": NODE_NAME,
        "os": platform.platform(terse=True),
        "yt_dlp": yt_dlp.version.__version__,
        "ffmpeg": ffmpeg,
        # yt-dlp needs a JavaScript runtime for YouTube only, so this is a warning, not a blocker.
        "js_runtime": js,
        "download_dir": DOWNLOAD_DIR,
        "free_mb": free_mb,
        "missing": missing,
        "warnings": [] if js else ["no JavaScript runtime (deno, node or quickjs), so YouTube may fail"],
    }


def authorized(header: str) -> bool:
    return bool(API_KEY) and hmac.compare_digest(header, f"Bearer {API_KEY}")


class Handler(BaseHTTPRequestHandler):
    server_version = "tg-video-dl-extractor"

    def _json(self, code: int, payload: dict):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            req = requirements()
            if not authorized(self.headers.get("Authorization", "")):
                return self._json(200, {"ok": req["ok"]})
            return self._json(200, req)
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/download":
            return self._json(404, {"error": "not found"})
        if not authorized(self.headers.get("Authorization", "")):
            return self._json(401, {"error": "unauthorized"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(min(length, 10_000)) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return self._json(400, {"error": "invalid JSON"})
        url = str(req.get("url", ""))
        if not allowed(url):
            return self._json(400, {"error": "unsupported link"})
        max_height = int(req.get("maxHeight") or 1080)

        global _active
        os.makedirs(DOWNLOAD_DIR, exist_ok=True)
        workdir = tempfile.mkdtemp(prefix="dl-", dir=DOWNLOAD_DIR)
        with _active_lock:
            _active += 1
        try:
            try:
                result = download(url, max_height, workdir)
            except yt_dlp.utils.DownloadError as e:
                msg = str(e).replace("ERROR: ", "")[:300]
                return self._json(422, {"error": msg})
            path, info = result["path"], result["info"]
            size = os.path.getsize(path)
            if size > MAX_BYTES:
                return self._json(413, {"error": f"file is {size // (1024 * 1024)} MB, over the limit"})
            ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
            meta = {
                "X-Filename": os.path.basename(path),
                "X-Title": info.get("title"),
                "X-Uploader": info.get("uploader") or info.get("channel"),
                "X-Duration": info.get("duration"),
                "X-Width": info.get("width"),
                "X-Height": info.get("height"),
                "X-Upload-Date": info.get("upload_date"),
                "X-Node": NODE_NAME,
            }
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(size))
            for k, v in meta.items():
                if v not in (None, ""):
                    self.send_header(k, quote(str(v)[:300], safe=""))
            self.end_headers()
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile, length=1024 * 1024)
        except Exception as e:  # noqa: BLE001 - always answer the Worker
            self.log_error("download failed for %s: %r", url, e)
            try:
                self._json(500, {"error": "unexpected error"})
            except Exception:
                pass
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
            with _active_lock:
                _active -= 1


def keep_updated():
    """Checks for a newer yt-dlp every UPDATE_HOURS and restarts into it once idle."""
    while True:
        time.sleep(UPDATE_HOURS * 3600)
        if not update_ytdlp():
            continue
        while True:
            with _active_lock:
                if _active == 0:
                    print("restarting to load the new yt-dlp", flush=True)
                    os.execv(sys.executable, [sys.executable, *sys.argv])
            time.sleep(5)


if __name__ == "__main__":
    if not API_KEY:
        raise SystemExit("Set API_KEY so only your Worker can use this service.")
    req = requirements()
    print(f"extractor {NODE_NAME} listening on :{PORT}, downloads in {DOWNLOAD_DIR}")
    if not req["ok"]:
        print("not ready for downloads, missing: " + ", ".join(req["missing"]))
    for w in req["warnings"]:
        print("warning: " + w)
    print(f"yt-dlp {yt_dlp.version.__version__}" + (f", checking for updates every {UPDATE_HOURS:g} h" if AUTO_UPDATE else ""), flush=True)
    if AUTO_UPDATE and UPDATE_HOURS > 0:
        threading.Thread(target=keep_updated, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
