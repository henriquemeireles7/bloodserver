#!/bin/sh
# Low-priority wrapper for playwright CLI so local browser e2e runs yield CPU & disk IO.
# Off switches: PLAYWRIGHT_UNRESTRICTED=1, GATE_UNRESTRICTED=1,
#   or touch "${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}/GATE_OFF" (or PLAYWRIGHT_OFF).
set -eu

CONFIG_DIR="${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}"
REAL="${PLAYWRIGHT_REAL:-$HOME/.local/share/uv/tools/playwright/bin/playwright}"

if [ "${PLAYWRIGHT_UNRESTRICTED:-0}" = "1" ] \
  || [ "${GATE_UNRESTRICTED:-0}" = "1" ] \
  || [ -f "$CONFIG_DIR/GATE_OFF" ] \
  || [ -f "$CONFIG_DIR/PLAYWRIGHT_OFF" ]; then
  exec "$REAL" "$@"
fi

case "${1:-}" in
  ""|-V|--version|-h|--help)
    exec "$REAL" "$@"
    ;;
esac

if command -v ionice >/dev/null 2>&1; then
  exec nice -n 19 ionice -c 3 "$REAL" "$@"
fi
exec nice -n 19 "$REAL" "$@"
