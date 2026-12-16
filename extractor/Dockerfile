# Small image for the yt-dlp service: Alpine, ffmpeg, and QuickJS as the JavaScript runtime
# yt-dlp needs for YouTube (a few MB, where Deno is about 100 MB).
FROM python:3.13-alpine

RUN apk add --no-cache ffmpeg quickjs

WORKDIR /app
COPY requirements.txt .
# Some of yt-dlp's optional packages may need compiling on Alpine; the compiler is removed after.
RUN apk add --no-cache --virtual .build gcc musl-dev libffi-dev \
    && pip install --no-cache-dir -r requirements.txt \
    && apk del .build
COPY server.py .

# server.py updates yt-dlp from PyPI on every start and daily while running (YTDLP_AUTO_UPDATE=0 stops it).
ENV PORT=8080 \
    DOWNLOAD_DIR=/tmp/downloads \
    MIN_FREE_MB=500 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "server.py"]
