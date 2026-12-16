"""Small yt-dlp HTTP service the Cloudflare Worker sends each link to.

GET /health
  Without the key: {"ok": true|false}. With "Authorization: Bearer <API_KEY>" it also says
  which requirements are present (yt-dlp, ffmpeg, a JavaScript runtime, free disk space in
  DOWNLOAD_DIR), so the Worker only picks machines that can actually download.

POST /download  {"url": "...", "maxHeight": 1080, "options": {...}}
  Authorization: Bearer <API_KEY>
  options are the chat's /settings (mode auto|audio|mute, codec, container, h265, gif,
  audioFormat, audioBitrate, betterAudio, dubLang, tiktokFullAudio, subtitles, metadata);
  see read_options(). Without them it saves the best H.264 MP4 up to maxHeight.
-> 200 with the file as the body, plus X-Filename / X-Title / X-Uploader / X-Duration /
   X-Width / X-Height / X-Upload-Date / X-Id / X-Extractor / X-Vcodec headers (URL-encoded).
   Errors are JSON {"error": "..."}.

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


# ---- settings (the same ones as cobalt's settings pages, sent by the Worker's /settings) ----

YOUTUBE_HOSTS = {"youtube.com", "youtu.be", "m.youtube.com"}
VIDEO_CODECS = {"h264": "^(avc|h264)", "av1": "^av0?1", "vp9": "^vp0?9"}
HEVC = "^(hev|hvc|h265|bytevc1)"
AUDIO_CODECS = {"best": "best", "mp3": "mp3", "ogg": "vorbis", "wav": "wav", "opus": "opus"}
BITRATES = {"320", "256", "128", "96", "64", "8"}


def _pick(o: dict, key: str, allowed, default):
    v = o.get(key, default)
    return v if v in allowed else default


def read_options(raw) -> dict:
    """Validates the Worker's settings; anything unknown falls back to the default."""
    o = raw if isinstance(raw, dict) else {}
    lang = lambda v: v if isinstance(v, str) and len(v) <= 8 and v.replace("-", "").isalnum() else ""  # noqa: E731
    return {
        "mode": _pick(o, "mode", {"auto", "audio", "mute"}, "auto"),
        "codec": _pick(o, "codec", set(VIDEO_CODECS), "h264"),
        "container": _pick(o, "container", {"auto", "mp4", "webm", "mkv"}, "auto"),
        "h265": o.get("h265") is True,
        "gif": o.get("gif", True) is not False,
        "audioFormat": _pick(o, "audioFormat", set(AUDIO_CODECS), "mp3"),
        "audioBitrate": _pick(o, "audioBitrate", BITRATES, "128"),
        "betterAudio": o.get("betterAudio") is True,
        "dubLang": lang(o.get("dubLang")),
        "tiktokFullAudio": o.get("tiktokFullAudio") is True,
        "subtitles": lang(o.get("subtitles")),
        "metadata": o.get("metadata", True) is not False,
    }


def build_ydl_opts(url: str, max_height: int, o: dict, workdir: str) -> dict:
    """yt-dlp options for these settings. Each choice falls back to the next best, like cobalt."""
    host = (urlparse(url).hostname or "").lower().removeprefix("www.")
    youtube = host in YOUTUBE_HOSTS
    tiktok = "tiktok.com" in host
    mode = o["mode"]

    # "?" keeps formats whose codec isn't known (Twitter's), so only known HEVC is skipped.
    no_hevc = "" if o["h265"] else f"[vcodec!~=?'{HEVC}']"
    prefer = f"[vcodec~='{VIDEO_CODECS[o['codec']]}']" if youtube else ""
    # Telegram plays H.264 with AAC in MP4, so prefer AAC unless YouTube is set to av1/vp9/webm.
    m4a = not youtube or (o["codec"] == "h264" and o["container"] in ("auto", "mp4"))
    base = ["ba[ext=m4a]", "ba"] if m4a else ["ba"]
    lang = f"[language^={o['dubLang']}]" if o["dubLang"] and youtube else ""
    audios = [a.replace("ba", f"ba{lang}", 1) for a in base] + base if lang else base

    if mode == "audio":
        fmt = "/".join((["audio"] if tiktok and o["tiktokFullAudio"] else []) + audios + ["b"])
    elif mode == "mute":
        fmt = "/".join(dict.fromkeys([f"bv{prefer}{no_hevc}", f"bv{no_hevc}", "bv", f"b{no_hevc}", "b"]))
    else:
        videos = list(dict.fromkeys([f"bv*{prefer}{no_hevc}", f"bv*{no_hevc}", "bv*"]))
        fmt = "/".join([f"{v}+{a}" for v in videos for a in audios] + [f"b{no_hevc}", "b"])

    if youtube and o["container"] != "auto":
        container = "mkv" if o["container"] == "mkv" else f"{o['container']}/mkv"
    elif youtube and o["codec"] != "h264":
        container = "webm/mkv"
    else:
        container = "mp4/mkv"

    opts = {
        "outtmpl": os.path.join(workdir, "%(id)s.%(ext)s"),
        "format": fmt,
        # Highest quality up to max_height; if there's none that small, the next best.
        "format_sort": [f"res:{max_height}"] + (["abr"] if mode == "audio" and o["betterAudio"] else []),
        "merge_output_format": container,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "max_filesize": MAX_BYTES,
        "postprocessors": [],
    }
    if mode == "audio":
        codec = AUDIO_CODECS[o["audioFormat"]]
        opts["postprocessors"].append({"key": "FFmpegExtractAudio", "preferredcodec": codec})
        # yt-dlp reads small numbers as VBR levels, so the bitrate goes straight to ffmpeg.
        if codec not in ("best", "wav"):
            args = ["-b:a", f"{o['audioBitrate']}k"]
            if int(o["audioBitrate"]) < 32:
                # Full-rate mp3 can't go below 32 kb/s, so very low bitrates need a lower sample rate.
                args += ["-ar", "16000"]
            opts["postprocessor_args"] = {"extractaudio+ffmpeg": args}
    elif o["subtitles"]:
        opts.update({"writesubtitles": True, "subtitleslangs": [o["subtitles"], f"{o['subtitles']}-.*"]})
        opts["postprocessors"].append({"key": "FFmpegEmbedSubtitle", "already_have_subtitle": False})
    if o["metadata"]:
        opts["postprocessors"].append({"key": "FFmpegMetadata", "add_metadata": True})
    return opts


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True, timeout=600)


def _has_audio(path: str) -> bool:
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                          "-of", "csv=p=0", path], capture_output=True, text=True, timeout=60)
    return bool(out.stdout.strip())


def is_twitter_gif(info: dict) -> bool:
    """Twitter/X serves GIFs as silent looping MP4s from /tweet_video/."""
    if not str(info.get("extractor_key", "")).lower().startswith("twitter"):
        return False
    urls = [f.get("url") or "" for f in info.get("requested_formats") or [info]]
    return any("/tweet_video/" in u for u in urls)


def download(url: str, max_height: int, workdir: str, options=None) -> dict:
    o = read_options(options)
    opts = build_ydl_opts(url, max_height, o, workdir)
    if COOKIES_FILE and os.path.exists(COOKIES_FILE):
        opts["cookiefile"] = COOKIES_FILE
    # YouTube needs a JavaScript runtime; use whichever is installed (the image has Deno).
    opts["js_runtimes"] = {"deno": {}, "node": {}, "quickjs": {}}
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
        path = ydl.prepare_filename(info)
        if info.get("requested_downloads"):
            path = info["requested_downloads"][0]["filepath"]
    if not os.path.exists(path):
        raise RuntimeError("yt-dlp reported success but the file is missing")

    if o["mode"] == "mute" and _has_audio(path):
        out = os.path.join(workdir, f"muted-{os.path.basename(path)}")
        _ffmpeg("-i", path, "-map", "0:v", "-c", "copy", out)
        path = out
    elif o["mode"] == "auto" and o["gif"] and is_twitter_gif(info):
        path = to_gif(path)
    return {"path": path, "info": info}


def to_gif(path: str) -> str:
    """A real GIF with its own colour palette, looping forever, as cobalt makes them."""
    out = os.path.splitext(path)[0] + ".gif"
    _ffmpeg("-i", path, "-vf", "split[a][b];[a]palettegen[p];[b][p]paletteuse", "-loop", "0", out)
    return out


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
                result = download(url, max_height, workdir, req.get("options"))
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
                "X-Id": info.get("id"),
                "X-Extractor": str(info.get("extractor_key") or "").lower(),
                "X-Vcodec": None if info.get("vcodec") in (None, "none") else info.get("vcodec"),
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
