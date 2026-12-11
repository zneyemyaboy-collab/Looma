#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PC_DIR="$ROOT/pc-server"
PORT="${PORT:-43310}"
LAN_ONLY=0

for arg in "$@"; do
  case "$arg" in
    --lan-only) LAN_ONLY=1 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (v22.15+ / v24+ recommended) is required." >&2
  exit 1
fi

if [[ ! -d "$PC_DIR/node_modules" ]]; then
  echo "[INFO] Installing pc-server dependencies..."
  npm --prefix "$PC_DIR" install
fi

export HOST="0.0.0.0"
export PORT="$PORT"
export AGENT_CONTROL_DISABLE_TELEMETRY="1"

SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if ! curl -fsS "http://127.0.0.1:$PORT/health?lite=1" >/dev/null 2>&1; then
  echo "[INFO] Starting Cantor pc-server on http://0.0.0.0:$PORT ..."
  (cd "$PC_DIR" && node src/server.mjs) &
  SERVER_PID=$!
else
  echo "[INFO] Detected running Cantor pc-server on port $PORT."
fi

PAIR_ARGS=("$ROOT/scripts/print-pairing.mjs")
if [[ "$LAN_ONLY" -eq 0 ]]; then
  PAIR_ARGS+=("--start-tunnel")
fi
node "${PAIR_ARGS[@]}"

if [[ -n "$SERVER_PID" ]]; then
  echo "[INFO] Cantor server running (Ctrl+C to stop)..."
  wait "$SERVER_PID"
fi
