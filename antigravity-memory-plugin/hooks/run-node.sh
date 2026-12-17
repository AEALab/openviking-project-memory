#!/bin/sh
set -eu
if [ -n "${OPENVIKING_NODE_BIN:-}" ] && [ -x "$OPENVIKING_NODE_BIN" ]; then
  exec "$OPENVIKING_NODE_BIN" "$@"
fi
if NODE_BIN="$(command -v node 2>/dev/null)"; then
  exec "$NODE_BIN" "$@"
fi
for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  if [ -x "$candidate" ]; then
    exec "$candidate" "$@"
  fi
done
echo "openviking-memory: node executable not found on PATH" >&2
exit 127
