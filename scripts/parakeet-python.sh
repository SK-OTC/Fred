#!/usr/bin/env bash
# The Python the recorder runs Parakeet with (PARAKEET_PYTHON in record.yml). Parakeet is installed in the background
# (scripts/parakeet-setup.sh), so this first waits for that to finish, then runs the venv's Python with the same arguments.
# If the install failed, or has not finished within PARAKEET_SETUP_WAIT_SEC (default 300), it exits with an error: the
# recorder then reports Parakeet as unavailable and uses Groq Whisper, as it does for any Parakeet start-up problem.
set -u
dir="${PARAKEET_SETUP_DIR:?PARAKEET_SETUP_DIR is not set}"
status="$dir/parakeet-setup.status"
wait_sec="${PARAKEET_SETUP_WAIT_SEC:-300}"
waited=0
while [ ! -f "$status" ]; do
  if [ "$waited" -ge "$wait_sec" ]; then
    echo "parakeet setup did not finish within ${wait_sec}s" >&2
    exit 3
  fi
  sleep 1
  waited=$((waited + 1))
done
if [ "$(cat "$status")" != ok ]; then
  echo "parakeet setup failed" >&2
  exit 4
fi
exec "$dir/venv/bin/python" "$@"
