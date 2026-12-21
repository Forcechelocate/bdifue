#!/bin/bash
# 哈基金 · 打开网页（双击即可）
# 已有实例直接开浏览器；没有就在后台起一个（关掉终端也不影响）。
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${HAJIJIN_WEBUI_PORT:-5391}"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  for c in "$HOME/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [ -x "$c" ]; then NODE_BIN="$c"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "找不到 node，请先安装 Node.js 或把 node 加进 PATH"
  exit 1
fi

URL="http://127.0.0.1:${PORT}/#mirror"

if curl -sf -m 1 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
  open "$URL"
  exit 0
fi

mkdir -p "$HOME/.dsh/hajijin/logs"
nohup "$NODE_BIN" "$DIR/tools/serve-webui.mjs" --port "$PORT" >>"$HOME/.dsh/hajijin/logs/webui.log" 2>&1 &
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if curl -sf -m 1 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.3
done
open "$URL"
