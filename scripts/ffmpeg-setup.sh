#!/usr/bin/env bash
# Makes sure ffmpeg and ffprobe are installed. record.yml starts this in the background, so the recorder joins the call
# straight away; ffmpeg is only needed once the meeting is over (pipeline/ffmpeg.mjs waits for this install).
# Usage: scripts/ffmpeg-setup.sh <dir>
# At the end it writes "ok" or "failed" to <dir>/ffmpeg-setup.status (all at once, so nobody reads half a file).
set -u
dir="$1"
status="$dir/ffmpeg-setup.status"
rm -f "$status" "$status.tmp"
result=failed
if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
  result=ok
elif sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg && command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
  result=ok
fi
command -v ffmpeg >/dev/null && ffmpeg -version | head -n 1
echo "$result" >"$status.tmp"
mv "$status.tmp" "$status"
echo "ffmpeg setup: $result"
