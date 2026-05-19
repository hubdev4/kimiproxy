#!/usr/bin/env bash
set -euo pipefail

echo "[kimiproxy] Cleaning up zombie processes from previous runs..."

# Kill the main kimiproxy node process
if pgrep -f "kimiproxy.*src/index.ts" > /dev/null 2>&1; then
  echo "[kimiproxy] Killing existing kimiproxy node process..."
  pkill -f "kimiproxy.*src/index.ts" 2>/dev/null || true
fi

# Kill chromium instances using the kimi profile
if pgrep -f "chrome-headless-shell.*kimi_profile" > /dev/null 2>&1; then
  echo "[kimiproxy] Killing zombie chromium processes..."
  pkill -f "chrome-headless-shell.*kimi_profile" 2>/dev/null || true
fi

sleep 1

# Verify port 46292 is free
if ss -tlnp 2>/dev/null | grep -q ":46292 " || netstat -tlnp 2>/dev/null | grep -q ":46292 "; then
  echo "[kimiproxy] Port 46292 still in use, force killing..."
  fuser -k 46292/tcp 2>/dev/null || true
  sleep 1
fi

cd /root/.hermes/apps/kimiproxy
export PORT="${PORT:-46292}"
export PLAYWRIGHT_HEADLESS="${PLAYWRIGHT_HEADLESS:-true}"
export KIMIPROXY_DEV_LOG="${KIMIPROXY_DEV_LOG:-true}"
export KIMIPROXY_LOG_DIR="${KIMIPROXY_LOG_DIR:-/root/.hermes/apps/kimiproxy/logs}"
mkdir -p "${KIMIPROXY_LOG_DIR}"
echo "[kimiproxy] Starting on port ${PORT} (dev log: ${KIMIPROXY_DEV_LOG}, log dir: ${KIMIPROXY_LOG_DIR})..."
exec npm start
