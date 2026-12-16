# Test-only image for the end-to-end run: the real extractor/server.py, with yt-dlp replaced
# by a stub that "downloads" a generated file, so the test needs no internet and no ffmpeg.
# Built with build_context = ../extractor (see test/e2e/run.mjs).
FROM python:3.12-slim
WORKDIR /app
COPY server.py .
COPY <<'PY' /stub/yt_dlp/__init__.py
import os
class _V:
    __version__ = "stub"
version = _V()
class utils:
    class DownloadError(Exception):
        pass
class YoutubeDL:
    def __init__(self, opts):
        self.opts = opts
    def __enter__(self):
        return self
    def __exit__(self, *a):
        pass
    def extract_info(self, url, download=True):
        if "private" in url.lower():
            raise utils.DownloadError("ERROR: This video is private")
        size = 3 * 1024 * 1024
        path = self.opts["outtmpl"].replace("%(id)s", "stub").replace("%(ext)s", "mp4")
        with open(path, "wb") as f:
            f.write(bytes(i % 251 for i in range(size)))
        return {"id": "stub", "title": "Stub clip from " + url, "uploader": "tester", "duration": 12,
                "width": 720, "height": 1280, "upload_date": "20261215",
                "requested_downloads": [{"filepath": path}]}
    def prepare_filename(self, info):
        return ""
PY
ENV PYTHONPATH=/stub PORT=8080 YTDLP_AUTO_UPDATE=0
CMD ["python", "server.py"]
