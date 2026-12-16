#!/bin/sh
# Runs inside the built image (CI mounts this folder at /tests). Makes the stream layouts the
# sites serve, H.264/AAC and VP9/Opus as separate DASH video and audio, HLS in MPEG-TS
# segments, and a plain MP4, serves them locally, and has the real yt-dlp download each with
# the server's format choice. That exercises the ffmpeg merge and fixup steps end to end.
set -eu
W=/tmp/formats
mkdir -p "$W/dash" "$W/dashvp9" "$W/hls" "$W/out"
cd "$W"
SRC="-f lavfi -i testsrc=duration=4:size=640x360:rate=30 -f lavfi -i sine=duration=4"
ffmpeg -loglevel error $SRC -map 0 -map 1 -c:v libx264 -c:a aac -f dash \
  -adaptation_sets "id=0,streams=v id=1,streams=a" dash/manifest.mpd
ffmpeg -loglevel error $SRC -map 0 -map 1 -c:v libvpx-vp9 -deadline realtime -c:a libopus -f dash \
  -dash_segment_type webm -adaptation_sets "id=0,streams=v id=1,streams=a" dashvp9/manifest.mpd
ffmpeg -loglevel error $SRC -c:v libx264 -c:a aac -f hls -hls_time 1 -hls_playlist_type vod hls/index.m3u8
ffmpeg -loglevel error $SRC -c:v libx264 -c:a aac direct.mp4

python -m http.server 8765 --bind 127.0.0.1 >/dev/null 2>&1 &
sleep 1
F='bv*[height<=1080][vcodec^=avc]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b'
fail=0
for u in dash/manifest.mpd dashvp9/manifest.mpd hls/index.m3u8 direct.mp4; do
  out="out/$(echo "$u" | tr / _).mp4"
  if python -m yt_dlp -q --no-warnings -f "$F" --merge-output-format mp4 -o "$out" "http://127.0.0.1:8765/$u"; then
    streams=$(ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "$out" | tr '\n' ' ')
    echo "ok   $u -> $streams"
    case "$streams" in *" "*" "*) ;; *) echo "FAIL $u: expected video and audio"; fail=1 ;; esac
  else
    echo "FAIL $u"; fail=1
  fi
done
exit $fail
