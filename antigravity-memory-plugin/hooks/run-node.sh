#!/bin/sh
set -eu

if [ -n "${OPENVIKING_NODE_BIN:-}" ] && [ -x "$OPENVIKING_NODE_BIN" ]; then
  exec "$OPENVIKING_NODE_BIN" "$@"
fi

node_major() {
  ver="$("$1" -v 2>/dev/null || true)"
  ver="${ver#v}"
  ver="${ver%%.*}"
  ver="${ver%%[!0-9]*}"
  case "$ver" in
    ''|*[!0-9]*) echo 0 ;;
    *) echo "$ver" ;;
  esac
}

version_score() {
  v="${1#v}"
  maj="${v%%.*}"
  rest="${v#*.}"
  if [ "$rest" = "$v" ]; then
    min=0
    pat=0
  else
    min="${rest%%.*}"
    pat="${rest#*.}"
    [ "$pat" = "$rest" ] && pat=0
  fi
  maj="${maj%%[!0-9]*}"
  min="${min%%[!0-9]*}"
  pat="${pat%%[!0-9]*}"
  case "$maj" in ''|*[!0-9]*) maj=0 ;; esac
  case "$min" in ''|*[!0-9]*) min=0 ;; esac
  case "$pat" in ''|*[!0-9]*) pat=0 ;; esac
  echo $((maj * 1000000 + min * 1000 + pat))
}

SELECTED_NODE=""
FALLBACK_NODE=""
FALLBACK_MAJOR=0

consider_node() {
  cand="$1"
  [ -n "$cand" ] && [ -x "$cand" ] || return 1
  maj="$(node_major "$cand")"
  if [ "$maj" -ge 22 ]; then
    SELECTED_NODE="$cand"
    return 0
  fi
  if [ -z "$FALLBACK_NODE" ] || [ "$maj" -gt "$FALLBACK_MAJOR" ]; then
    FALLBACK_NODE="$cand"
    FALLBACK_MAJOR="$maj"
  fi
  return 1
}

if NODE_BIN="$(command -v node 2>/dev/null || true)" && consider_node "$NODE_BIN"; then
  exec "$SELECTED_NODE" "$@"
fi

for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  if consider_node "$candidate"; then
    exec "$SELECTED_NODE" "$@"
  fi
done

if [ -n "${HOME:-}" ]; then
  for candidate in \
    "$HOME/.volta/bin/node" \
    "$HOME/.local/share/mise/shims/node" \
    "$HOME/.asdf/shims/node"
  do
    if consider_node "$candidate"; then
      exec "$SELECTED_NODE" "$@"
    fi
  done

  BEST_VM_NODE=""
  BEST_VM_SCORE=-1
  for dir in "$HOME"/.nvm/versions/node/*; do
    cand="$dir/bin/node"
    [ -x "$cand" ] || continue
    score="$(version_score "${dir##*/}")"
    if [ "$score" -gt "$BEST_VM_SCORE" ]; then
      BEST_VM_SCORE="$score"
      BEST_VM_NODE="$cand"
    fi
  done
  for dir in "$HOME"/.fnm/node-versions/*; do
    cand="$dir/installation/bin/node"
    [ -x "$cand" ] || continue
    score="$(version_score "${dir##*/}")"
    if [ "$score" -gt "$BEST_VM_SCORE" ]; then
      BEST_VM_SCORE="$score"
      BEST_VM_NODE="$cand"
    fi
  done
  if [ -n "$BEST_VM_NODE" ] && consider_node "$BEST_VM_NODE"; then
    exec "$SELECTED_NODE" "$@"
  fi
fi

if [ -n "$FALLBACK_NODE" ]; then
  exec "$FALLBACK_NODE" "$@"
fi

echo "openviking-memory: node executable not found on PATH" >&2
exit 127
