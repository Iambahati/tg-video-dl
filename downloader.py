import asyncio
import os
import uuid

import yt_dlp

from config import DOWNLOAD_DIR, MAX_FILESIZE_BYTES


class DownloadError(Exception):
    pass


class FileTooLargeError(DownloadError):
    def __init__(self, filesize_bytes: int):
        self.filesize_bytes = filesize_bytes
        super().__init__(f"File is {filesize_bytes} bytes, exceeds limit")


def _extract_metadata(info: dict) -> dict:
    width = info.get("width")
    height = info.get("height")
    resolution = f"{width}x{height}" if width and height else None
    return {
        "title": info.get("title"),
        "uploader": info.get("uploader") or info.get("channel"),
        "duration_seconds": int(info["duration"]) if info.get("duration") else None,
        "resolution": resolution,
        "upload_date": info.get("upload_date"),  # YYYYMMDD
    }


def _run_download(url: str) -> dict:
    job_id = uuid.uuid4().hex
    out_template = os.path.join(DOWNLOAD_DIR, f"{job_id}.%(ext)s")

    ydl_opts = {
        "outtmpl": out_template,
        "format": f"bv*[filesize<{MAX_FILESIZE_BYTES}]+ba/b[filesize<{MAX_FILESIZE_BYTES}]/b",
        "merge_output_format": "mp4",
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "max_filesize": MAX_FILESIZE_BYTES,
    }

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=True)
        filepath = ydl.prepare_filename(info)
        if info.get("requested_downloads"):
            filepath = info["requested_downloads"][0]["filepath"]

    if not os.path.exists(filepath):
        raise DownloadError("yt-dlp reported success but output file is missing")

    filesize_bytes = os.path.getsize(filepath)
    if filesize_bytes > MAX_FILESIZE_BYTES:
        os.remove(filepath)
        raise FileTooLargeError(filesize_bytes)

    metadata = _extract_metadata(info)
    metadata["filepath"] = filepath
    metadata["filesize_bytes"] = filesize_bytes
    return metadata


async def download_video(url: str) -> dict:
    """Download a video via yt-dlp in a worker thread and return its metadata + local path."""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, _run_download, url)
