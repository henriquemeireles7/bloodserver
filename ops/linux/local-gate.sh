#!/bin/sh
# Linux local CPU gate. Use one blocking lock per single-slot pool.
# Usage: local-gate.sh <pool:blood|media|tools> <max_slots> <cmd> [args...]
# Hard timeout inside the lock defaults to 480s (8m); set GATE_TIMEOUT_SEC=0 to disable.
# Off switches: GATE_UNRESTRICTED=1 or touch ~/.config/bloodserver/GATE_OFF
set -eu
# Count kernel waiters for the single Linux Blood slot.
blood_status() {
  file=/tmp/bloodserver-gate-blood-0.lock
  if [ ! -e "$file" ]; then
    printf '%s\n' '{"active":0,"waiting":0}'
    return
  fi
  devino=$(stat -Lc '%Hd %Ld %i' "$file") || return 1
  key=$(printf '%02x:%02x:%s' $devino)
  awk -v key="$key" '
    $2 == "FLOCK" && $6 == key {
      active_pids[$5] = 1
      if ($4 == "WRITE") has_write = 1
      else read_pids[$5] = 1
    }
    $2 == "->" && $3 == "FLOCK" && $7 == key {
      wait_pids[$6] = 1
    }
    END {
      active = 0
      if (has_write) {
        active = 1
      } else {
        for (p in read_pids) active++
      }
      waiting = 0
      for (p in wait_pids) {
        if (!(p in active_pids)) waiting++
      }
      printf "{\"active\":%d,\"waiting\":%d}\n", active, waiting
    }
  ' /proc/locks
}
if [ "$#" -eq 1 ] && [ "$1" = "--status" ]; then
  blood_status
  exit
fi
[ "$#" -ge 3 ] || exit 64
case "$1" in blood|media|tools) ;; *) exit 64 ;; esac
case "$2" in ""|0*|*[!0-9]*|???*) exit 64 ;; esac
POOL="$1"
MAX_SLOTS="$2"
shift 2

if [ "${GATE_UNRESTRICTED:-0}" = "1" ] || [ -f "$HOME/.config/bloodserver/GATE_OFF" ]; then
  exec "$@"
fi

if [ "$POOL" = "blood" ]; then
  export BLOOD_JOBS=1
else
  export BLOOD_JOBS="${BLOOD_JOBS:-2}"
  if [ "$BLOOD_JOBS" -gt 2 ] 2>/dev/null; then export BLOOD_JOBS=2; fi
fi
export OMP_NUM_THREADS="${OMP_NUM_THREADS:-2}"
export RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-2}"
export OPENBLAS_NUM_THREADS="${OPENBLAS_NUM_THREADS:-2}"
export MKL_NUM_THREADS="${MKL_NUM_THREADS:-2}"
export TOKIO_WORKER_THREADS="${TOKIO_WORKER_THREADS:-2}"
export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-2}"

GATE_TIMEOUT_SEC="${GATE_TIMEOUT_SEC:-480}"
case "$GATE_TIMEOUT_SEC" in
  ""|*[!0-9]*) GATE_TIMEOUT_SEC=480 ;;
esac

# Keep our place in the kernel wait queue. --close prevents test servers
# inheriting the lock, and flock forwards the command's exit status.
# Timeout wraps the command INSIDE flock so queue wait never eats runtime,
# and kills the child process group if a test hangs.
if [ "$MAX_SLOTS" = 1 ]; then
  if command -v ionice >/dev/null 2>&1; then
    set -- ionice -c 3 "$@"
  fi
  set -- nice -n 19 "$@"
  if [ "$GATE_TIMEOUT_SEC" != "0" ] && command -v timeout >/dev/null 2>&1; then
    set -- timeout --kill-after=15s "${GATE_TIMEOUT_SEC}s" "$@"
  fi
  exec flock --close "/tmp/bloodserver-gate-${POOL}-0.lock" "$@"
fi

LOCKED=""
TRY=0
while [ -z "$LOCKED" ]; do
  i=0
  while [ "$i" -lt "$MAX_SLOTS" ]; do
    LOCKFILE="/tmp/bloodserver-gate-${POOL}-${i}.lock"
    exec 9>>"$LOCKFILE"
    if flock -n 9 2>/dev/null; then
      LOCKED="$i"
      break
    fi
    exec 9>&-
    i=$((i + 1))
  done
  if [ -z "$LOCKED" ]; then
    S=$(( ($$ + TRY) % MAX_SLOTS ))
    TRY=$((TRY + 1))
    LOCKFILE="/tmp/bloodserver-gate-${POOL}-${S}.lock"
    exec 9>>"$LOCKFILE"
    if flock -w 2 9 2>/dev/null; then
      LOCKED="$S"
      break
    fi
    exec 9>&-
  fi
done

# Close FD 9 in the child subshell so orphaned grandchildren (e.g. test HTTP servers)
# never inherit the flock and deadlock the local gate after the command exits.
rc=0
if command -v ionice >/dev/null 2>&1; then
  set -- ionice -c 3 "$@"
fi
set -- nice -n 19 "$@"
if [ "$GATE_TIMEOUT_SEC" != "0" ] && command -v timeout >/dev/null 2>&1; then
  set -- timeout --kill-after=15s "${GATE_TIMEOUT_SEC}s" "$@"
fi
( exec 9>&-; exec "$@" ) || rc=$?
exec 9>&-
exit "$rc"
