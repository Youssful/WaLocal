#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "========================================================"
echo "  WhatsApp LM Studio Auto-Reply Bot"
echo "========================================================"
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js is not installed."
  echo "Install Node.js 20+ from: https://nodejs.org/"
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[ERROR] Node.js 20+ is required (found $(node -v))."
  echo "Update from: https://nodejs.org/"
  exit 1
fi

if [ ! -d "node_modules/qrcode" ]; then
  echo "[SETUP] Installing / updating dependencies..."
  npm install
  echo ""
fi

echo "[INFO] Starting bot and local web dashboard... (Press Ctrl+C to stop)"
echo "[INFO] The dashboard will open automatically in your browser."
echo ""
exec node src/index.js
