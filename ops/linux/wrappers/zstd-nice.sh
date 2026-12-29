#!/bin/sh
# Low-priority wrapper for zstd / unzstd / zstdcat.
# Prevents big archive unpacks (e.g. under /tmp) from starving interactive/agent CPU & disk IO.
# Preserves argv[0] semantics for unzstd (-d) and zstdcat (-dc) and exact exit codes.
# Off switches: ZSTD_UNRESTRICTED=1, GATE_UNRESTRICTED=1,
#   or touch "${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}/GATE_OFF" (or ZSTD_OFF).
set -eu

CONFIG_DIR="${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}"
BASE=$(basename -- "$0")

case "$BASE" in
  unzstd)
    REAL="${ZSTD_REAL_UNZSTD:-/usr/bin/unzstd}"
    if [ ! -x "$REAL" ]; then
      REAL="${ZSTD_REAL:-/usr/bin/zstd}"
      set -- -d "$@"
    fi
    ;;
  zstdcat)
    REAL="${ZSTD_REAL_ZSTDCAT:-/usr/bin/zstdcat}"
    if [ ! -x "$REAL" ]; then
      REAL="${ZSTD_REAL:-/usr/bin/zstd}"
      set -- -dc "$@"
    fi
    ;;
  *)
    REAL="${ZSTD_REAL:-/usr/bin/zstd}"
    ;;
esac

if [ "${ZSTD_UNRESTRICTED:-0}" = "1" ] \
  || [ "${GATE_UNRESTRICTED:-0}" = "1" ] \
  || [ -f "$CONFIG_DIR/GATE_OFF" ] \
  || [ -f "$CONFIG_DIR/ZSTD_OFF" ]; then
  exec "$REAL" "$@"
fi

case "${1:-}" in
  -V|--version|-h|-H|--help)
    exec "$REAL" "$@"
    ;;
esac

if command -v ionice >/dev/null 2>&1; then
  exec nice -n 19 ionice -c 3 "$REAL" "$@"
fi
exec nice -n 19 "$REAL" "$@"
