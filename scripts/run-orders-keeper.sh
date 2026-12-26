#!/usr/bin/env bash
# Fills due limit orders. Runs from cron on the Hostinger app account, because the
# database only listens on that machine:
#
#   */5 * * * * /home/kaleidofi-app/htdocs/app.kaleidofi.xyz/scripts/run-orders-keeper.sh
#
# Needs KEEPER_PRIVATE_KEY in the app's .env. Without it, it logs one line and stops.
set -uo pipefail
cd "$(dirname "$0")/.."
LOG="$HOME/orders-keeper.log"
exec 9>"$HOME/.orders-keeper.lock"
flock -n 9 || exit 0

NODE_BIN="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | tail -1)"
export PATH="${NODE_BIN:+$NODE_BIN:}/usr/local/bin:/usr/bin:/bin"

# Keep the log to its last 5,000 lines.
if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 10000 ]; then
  tail -5000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

echo "== $(date -u +%FT%TZ)" >> "$LOG"
if ! grep -qE '^KEEPER_PRIVATE_KEY=.' .env; then
  echo "KEEPER_PRIVATE_KEY is not set in .env; no orders filled" >> "$LOG"
  exit 0
fi
timeout 280 node_modules/.bin/tsx scripts/fill-orders.mts >> "$LOG" 2>&1
