# syntax=docker/dockerfile:1
# yt-dlp service image: Debian slim, a full ffmpeg, Deno, and yt-dlp in a virtualenv.
# Built in stages so the final image carries only what runs: no compilers, no apt lists,
# no ffmpeg headers, docs or ffplay. The big, rarely changing parts come first, so editing
# server.py rebuilds only the last layer.

ARG PYTHON_IMAGE=python:3.13-slim

# --- ffmpeg: BtbN's full GPL build with shared libraries (yt-dlp's own ffmpeg builds are a
# fork of these). ffmpeg and ffprobe share one copy of the codec libraries, instead of two
# static binaries or Debian's ffmpeg with its desktop and graphics dependencies.
FROM ${PYTHON_IMAGE} AS ffmpeg
ARG TARGETARCH
ARG FFMPEG_BRANCH=9.1
RUN --mount=type=cache,target=/cache <<'PY' python3
import os, shutil, tarfile, urllib.request
arch = {"amd64": "linux64", "arm64": "linuxarm64"}[os.environ.get("TARGETARCH") or "amd64"]
branch = os.environ["FFMPEG_BRANCH"]
name = f"ffmpeg-n{branch}-latest-{arch}-gpl-shared-{branch}.tar.xz"
cached = f"/cache/{name}"
if not os.path.exists(cached):
    url = f"https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/{name}"
    with urllib.request.urlopen(url, timeout=300) as r, open(cached + ".part", "wb") as f:
        shutil.copyfileobj(r, f)
    os.rename(cached + ".part", cached)
with tarfile.open(cached) as t:
    root = t.getnames()[0].split("/")[0]
    bins = {f"{root}/bin/ffmpeg", f"{root}/bin/ffprobe"}
    keep = [m for m in t.getmembers()
            if m.name in bins or (m.name.startswith(f"{root}/lib/") and ".so" in m.name)]
    t.extractall("/tmp/ff", members=keep, filter="data")
shutil.move(f"/tmp/ff/{root}", "/opt/ffmpeg")
PY

# --- Python packages, in a virtualenv that is copied over whole.
FROM ${PYTHON_IMAGE} AS venv
COPY requirements.txt /tmp/
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m venv /opt/venv && /opt/venv/bin/pip install -r /tmp/requirements.txt

# --- The image that runs.
FROM ${PYTHON_IMAGE}
# yt-dlp needs a JavaScript runtime for YouTube; Deno is the one it recommends.
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno
COPY --from=ffmpeg /opt/ffmpeg /opt/ffmpeg
RUN echo /opt/ffmpeg/lib > /etc/ld.so.conf.d/ffmpeg.conf && ldconfig \
    && ln -s /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/
COPY --from=venv /opt/venv /opt/venv
WORKDIR /app
COPY server.py .

# server.py updates yt-dlp from PyPI on every start and daily while running
# (YTDLP_AUTO_UPDATE=0 stops it), so the image never runs a stale yt-dlp.
ENV PATH=/opt/venv/bin:$PATH \
    PORT=8080 \
    DOWNLOAD_DIR=/tmp/downloads \
    MIN_FREE_MB=500 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "server.py"]
