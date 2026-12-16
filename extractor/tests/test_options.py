"""Checks that /settings choices reach yt-dlp the way cobalt applies them.

Run inside the image (CI mounts this folder at /tests) or locally next to server.py:
  python -m unittest discover -s tests -v
The first part only asks yt-dlp which formats it would pick from made-up format lists; the
second makes real streams with ffmpeg, serves them locally and downloads them with server.py.
"""

import functools
import http.server
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.environ.get("SERVER_DIR") or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
os.environ.setdefault("API_KEY", "test")
import server  # noqa: E402
import yt_dlp  # noqa: E402


def fmt(fid, vcodec="none", acodec="none", height=None, ext="mp4", **extra):
    return {"format_id": fid, "url": f"https://media.example/{fid}", "protocol": "https", "ext": ext,
            "vcodec": vcodec, "acodec": acodec, "height": height, "width": height and height * 16 // 9, **extra}


YOUTUBE = [
    fmt("avc1080", "avc1.640028", height=1080),
    fmt("avc720", "avc1.4d401f", height=720),
    fmt("vp1080", "vp09.00.40.08", height=1080, ext="webm"),
    fmt("av2160", "av01.0.12M.08", height=2160),
    fmt("m4a", acodec="mp4a.40.2", ext="m4a", language="en", language_preference=10, abr=128),
    fmt("opus", acodec="opus", ext="webm", language="en", language_preference=10, abr=160),
    # YouTube marks the original track with a higher language_preference than its dubs.
    fmt("m4a-es", acodec="mp4a.40.2", ext="m4a", language="es", language_preference=-1, abr=128),
]
TIKTOK = [
    fmt("h265-1080", "h265", "aac", height=1080),
    fmt("h264-720", "h264", "aac", height=720),
    fmt("audio", acodec="aac", ext="m4a"),
]
TWITTER = [fmt("http-720", None, None, height=720), fmt("http-360", None, None, height=360)]


def picked(url, formats, max_height=1080, **options):
    o = server.read_options(options)
    opts = server.build_ydl_opts(url, max_height, o, tempfile.gettempdir())
    opts.update(simulate=True, postprocessors=[])
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.process_ie_result({"id": "x", "title": "t", "extractor": "test", "extractor_key": "Test",
                                      "webpage_url": url, "formats": [dict(f) for f in formats]}, download=False)
    return [f["format_id"] for f in info.get("requested_formats") or [info]]


YT = "https://www.youtube.com/watch?v=x"


class FormatChoice(unittest.TestCase):
    def test_default_is_h264_with_aac_up_to_1080p(self):
        self.assertEqual(picked(YT, YOUTUBE), ["avc1080", "m4a"])

    def test_quality_caps_the_height(self):
        self.assertEqual(picked(YT, YOUTUBE, 720)[0], "avc720")

    def test_youtube_codec_preference(self):
        self.assertEqual(picked(YT, YOUTUBE, 4320, codec="av1")[0], "av2160")
        self.assertEqual(picked(YT, YOUTUBE, 1080, codec="vp9")[0], "vp1080")

    def test_dub_language(self):
        self.assertEqual(picked(YT, YOUTUBE, dubLang="es")[1], "m4a-es")
        self.assertEqual(picked(YT, YOUTUBE, dubLang="fr")[1], "m4a")  # not there: original

    def test_audio_and_mute_modes(self):
        self.assertEqual(picked(YT, YOUTUBE, mode="audio"), ["m4a"])
        self.assertEqual(picked(YT, YOUTUBE, mode="mute"), ["avc1080"])

    def test_h265_only_when_allowed(self):
        tiktok = "https://www.tiktok.com/@a/video/1"
        self.assertEqual(picked(tiktok, TIKTOK), ["h264-720"])
        self.assertEqual(picked(tiktok, TIKTOK, h265=True), ["h265-1080"])

    def test_tiktok_original_sound(self):
        tiktok = "https://www.tiktok.com/@a/video/1"
        self.assertEqual(picked(tiktok, TIKTOK, mode="audio", tiktokFullAudio=True), ["audio"])

    def test_unknown_codecs_still_download(self):
        self.assertEqual(picked("https://x.com/a/status/1", TWITTER), ["http-720"])

    def test_subtitles_container_and_better_audio(self):
        def opts(url=YT, **o):
            return server.build_ydl_opts(url, 1080, server.read_options(o), "/tmp")
        subs = opts(subtitles="en")
        self.assertTrue(subs["writesubtitles"])
        self.assertIn("FFmpegEmbedSubtitle", [p["key"] for p in subs["postprocessors"]])
        self.assertNotIn("writesubtitles", opts())
        self.assertEqual(opts(container="webm")["merge_output_format"], "webm/mkv")
        self.assertEqual(opts(codec="vp9")["merge_output_format"], "webm/mkv")
        self.assertEqual(opts()["merge_output_format"], "mp4/mkv")
        self.assertIn("abr", opts(mode="audio", betterAudio=True)["format_sort"])
        self.assertNotIn("FFmpegMetadata", [p["key"] for p in opts(metadata=False)["postprocessors"]])

    def test_bad_options_fall_back(self):
        o = server.read_options({"mode": "rm -rf", "dubLang": "en;x", "audioBitrate": "9999"})
        self.assertEqual((o["mode"], o["dubLang"], o["audioBitrate"]), ("auto", "", "128"))


def probe(path, entries="stream=codec_name"):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", entries, "-of", "csv=p=0", path],
                         capture_output=True, text=True, check=True)
    return [line for line in out.stdout.split() if line]


@unittest.skipUnless(shutil.which("ffmpeg"), "needs ffmpeg")
class RealDownloads(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        src = ["-f", "lavfi", "-i", "testsrc=duration=3:size=640x360:rate=30", "-f", "lavfi", "-i", "sine=duration=3"]
        os.makedirs(f"{cls.dir}/dash")
        server._ffmpeg(*src, "-map", "0", "-map", "1", "-c:v", "libx264", "-c:a", "aac", "-f", "dash",
                       "-adaptation_sets", "id=0,streams=v id=1,streams=a", f"{cls.dir}/dash/manifest.mpd")
        server._ffmpeg(*src, "-c:v", "libx264", "-c:a", "aac", f"{cls.dir}/clip.mp4")
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=cls.dir)
        handler.log_message = lambda *a: None
        cls.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        shutil.rmtree(cls.dir, ignore_errors=True)

    def get(self, **options):
        work = tempfile.mkdtemp(dir=self.dir)
        return server.download(f"{self.base}/dash/manifest.mpd", 1080, work, options)["path"]

    def test_video_merges_to_mp4_with_metadata(self):
        path = self.get()
        self.assertTrue(path.endswith(".mp4"), path)
        self.assertEqual(sorted(probe(path)), ["aac", "h264"])
        self.assertTrue(probe(path, "format_tags=title"), "title tag missing")

    def test_metadata_off(self):
        self.assertFalse(probe(self.get(metadata=False), "format_tags=title"))

    def test_audio_formats_and_bitrate(self):
        mp3 = self.get(mode="audio", audioFormat="mp3", audioBitrate="64")
        self.assertTrue(mp3.endswith(".mp3"), mp3)
        rate = int(probe(mp3, "stream=bit_rate")[0])
        self.assertTrue(56000 <= rate <= 72000, rate)
        low = self.get(mode="audio", audioFormat="mp3", audioBitrate="8")
        self.assertLess(int(probe(low, "stream=bit_rate")[0]), 16000)
        self.assertTrue(self.get(mode="audio", audioFormat="opus").endswith(".opus"))
        self.assertTrue(self.get(mode="audio", audioFormat="ogg").endswith(".ogg"))
        self.assertTrue(self.get(mode="audio", audioFormat="wav").endswith(".wav"))
        self.assertEqual(probe(self.get(mode="audio", audioFormat="best")), ["aac"])

    def test_mute_has_no_sound(self):
        self.assertEqual(probe(self.get(mode="mute")), ["h264"])

    def test_gif(self):
        work = tempfile.mkdtemp(dir=self.dir)
        shutil.copy(f"{self.dir}/clip.mp4", work)
        gif = server.to_gif(f"{work}/clip.mp4")
        self.assertEqual(probe(gif), ["gif"])
        self.assertTrue(server.is_twitter_gif({"extractor_key": "Twitter", "url": "https://video.twimg.com/tweet_video/a.mp4"}))
        self.assertFalse(server.is_twitter_gif({"extractor_key": "Twitter", "url": "https://video.twimg.com/ext_tw_video/1/a.mp4"}))


if __name__ == "__main__":
    unittest.main()
