#!/usr/bin/env bash
# Installs Parakeet (onnx-asr, pinned to the version it was tested with) and runs its Python checks. record.yml starts this in
# the background, so the recorder joins the call straight away; Parakeet is only needed once the meeting is over.
# Usage: scripts/parakeet-setup.sh <dir>   (the venv goes to <dir>/venv)
# At the end it writes "ok" or "failed" to <dir>/parakeet-setup.status (all at once, so nobody reads half a file).
# scripts/parakeet-python.sh waits for that file. A failure only means Parakeet is not used: Groq Whisper takes over.
set -u
dir="$1"
status="$dir/parakeet-setup.status"
rm -f "$status" "$status.tmp"
cd "$(dirname "$0")/.." # the repository root, for "python -m unittest pipeline...."
result=failed
if python3 -m venv "$dir/venv" &&
  "$dir/venv/bin/pip" install -q "onnx-asr[cpu,hub]==0.12.0" &&
  "$dir/venv/bin/python" -m unittest pipeline.test_parakeet_worker; then
  result=ok
fi
echo "$result" >"$status.tmp"
mv "$status.tmp" "$status"
echo "parakeet setup: $result"
