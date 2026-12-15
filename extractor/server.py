"""Small yt-dlp HTTP service the Cloudflare Worker calls when cobalt can't get a post.

POST /download  {"url": "...", "maxHeight": 1080}
  Authorization: Bearer <API_KEY>
-> 200 with the file as the body, plus X-Filename / X-Title / X-Uploader / X-Duration /
   X-Width / X-Height / X-Upload-Date headers (URL-encoded). Errors are JSON {"error": "..."}.

Same yt-dlp approach as ../downloader.py, but streamed back over HTTP instead of uploaded
to Telegram. The Worker runs this image on Cloudflare Containers (see worker/src/container.js);
it also runs anywhere else Docker runs.
"""

import hmac
import json
import mimetypes
import os
import shutil
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, urlparse

import yt_dlp

API_KEY = os.environ.get("API_KEY", "")
PORT = int(os.environ.get("PORT", "8080"))
MAX_FILESIZE_MB = int(os.environ.get("MAX_FILESIZE_MB", "500"))
MAX_BYTES = MAX_FILESIZE_MB * 1024 * 1024
COOKIES_FILE = os.environ.get("COOKIES_FILE")  # optional Netscape cookies.txt, helps with Instagram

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
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
        path = ydl.prepare_filename(info)
        if info.get("requested_downloads"):
            path = info["requested_downloads"][0]["filepath"]
    if not os.path.exists(path):
        raise RuntimeError("yt-dlp reported success but the file is missing")
    return {"path": path, "info": info}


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
            return self._json(200, {"ok": True, "yt_dlp": yt_dlp.version.__version__})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/download":
            return self._json(404, {"error": "not found"})
        auth = self.headers.get("Authorization", "")
        if not API_KEY or not hmac.compare_digest(auth, f"Bearer {API_KEY}"):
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

        workdir = tempfile.mkdtemp(prefix="dl-")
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


if __name__ == "__main__":
    if not API_KEY:
        raise SystemExit("Set API_KEY so only your Worker can use this service.")
    print(f"extractor listening on :{PORT}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
