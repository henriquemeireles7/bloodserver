#!/bin/sh
# Generic CPU/IO-safe wrapper for local benchmarks & load tests (e.g. bench.ts, k6, wrk).
# Usage: bench-gate.sh <cmd> [args...]
# Off switches: GATE_UNRESTRICTED=1 or touch "${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}/GATE_OFF"
set -eu

[ "$#" -ge 1 ] || { printf 'usage: %s <cmd> [args...]\n' "$(basename -- "$0")" >&2; exit 64; }

CONFIG_DIR="${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}"
if [ "${GATE_UNRESTRICTED:-0}" = "1" ] || [ -f "$CONFIG_DIR/GATE_OFF" ]; then
  exec "$@"
fi

export OMP_NUM_THREADS="${OMP_NUM_THREADS:-2}"
export RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-2}"
export OPENBLAS_NUM_THREADS="${OPENBLAS_NUM_THREADS:-2}"
export TOKIO_WORKER_THREADS="${TOKIO_WORKER_THREADS:-2}"
export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-2}"

if command -v ionice >/dev/null 2>&1; then
  exec nice -n 19 ionice -c 3 "$@"
fi
exec nice -n 19 "$@"
