#!/bin/sh
# Persistent CPU Immune System for Linux Blood hubs (single-instance via flock).
# Mitigates local CPU/IO leaks without ever killing active agent processes:
#   1. Self-heals standard blood symlinks and private scratch blood installs
#      ($HOME/.gemini/*/brain/*/scratch/*/bin/blood) so they route via blood-route
#      while protecting the shim's own REAL compiler path against exec loops.
#   2. Non-destructively throttles (renice 19 + ionice idle class 3) un-niced:
#      - direct blood/clang runs bypassing the shim
#      - local load tests / benchmarks (bench.ts, k6, wrk, hey, autocannon, ab)
#      - browser e2e runs (chromium, chrome, chrome-headless, playwright, blood-browser, firefox, webkit)
#      - heavy zstd / unzstd / /tmp tar+zstd unpacks
#   3. Reaps orphaned (PPID=1, >5m) heavy worker zombies and hard runaway ffmpeg/chrome-headless (>20m).
#   4. Prunes stale /tmp/bloodserver-*-slot-*.lockdir directories whose PID is dead.
#
# Off switches: CPU_GUARD_OFF=1 or touch "${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}/GUARD_OFF"
set -u

CONFIG_DIR="${BLOODSERVER_CONFIG_DIR:-$HOME/.config/bloodserver}"
STATE_DIR="${BLOODSERVER_STATE_DIR:-$HOME/.local/state/bloodserver}"
LOG="${CPU_GUARD_LOG:-$STATE_DIR/cpu-guard.log}"
LOCK="${CPU_GUARD_LOCK:-/tmp/bloodserver-cpu-guard.lock}"
PIDFILE="${CPU_GUARD_PIDFILE:-/tmp/bloodserver-cpu-guard.pid}"
SLOT_LOCK_GLOB="${CPU_GUARD_SLOT_LOCK_GLOB:-/tmp/bloodserver-*-slot-*.lockdir}"
INTERVAL="${CPU_GUARD_INTERVAL:-20}"
REAP_ENABLED="${CPU_GUARD_REAP:-1}"

case "$INTERVAL" in
  ""|0|*[!0-9]*) INTERVAL=20 ;;
esac

[ -d "$STATE_DIR" ] || mkdir -p "$STATE_DIR"

HAS_IONICE=0
command -v ionice >/dev/null 2>&1 && HAS_IONICE=1

# Lazy timestamp + dirty flag so quiet sweeps spawn zero date/wc processes
SWEEP_NOW=""
LOG_DIRTY=0

log_event() {
  if [ -z "$SWEEP_NOW" ]; then
    SWEEP_NOW=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  fi
  printf '%s %s\n' "$SWEEP_NOW" "$1" >> "$LOG"
  LOG_DIRTY=1
}

# Pure POSIX lookup for the fleet blood shim (zero unnecessary forks on steady state)
SHIM_PATH=""
PROT_REAL=""

init_blood_paths() {
  if [ -n "${CPU_GUARD_BLOOD_SHIM:-}" ]; then
    SHIM_PATH="$CPU_GUARD_BLOOD_SHIM"
  elif [ -n "${BLOOD_SHIM:-}" ]; then
    SHIM_PATH="$BLOOD_SHIM"
  else
    case "$0" in
      */*) script_dir="${0%/*}" ;;
      *) script_dir="." ;;
    esac
    if [ -x "$script_dir/blood" ]; then
      SHIM_PATH=$(CDPATH='' cd -- "$script_dir" 2>/dev/null && printf '%s/blood' "$(pwd)")
    else
      for cand in "$HOME/.local/bin/blood" "$HOME/.blood/bin/blood"; do
        if [ -L "$cand" ]; then
          tgt=$(readlink -f "$cand" 2>/dev/null || true)
          if [ -n "$tgt" ] && [ -x "$tgt" ]; then
            SHIM_PATH="$tgt"
            break
          fi
        fi
      done
    fi
  fi

  if [ -n "${CPU_GUARD_BLOOD_REAL:-}" ]; then
    PROT_REAL="$CPU_GUARD_BLOOD_REAL"
  elif [ -n "$SHIM_PATH" ] && [ -r "$SHIM_PATH" ]; then
    # Pure POSIX parsing of REAL=... from shell shims (0 forks)
    first_line=""
    {
      IFS= read -r first_line || first_line=""
      case "$first_line" in
        '#!'*)
          while IFS= read -r line; do
            case "$line" in
              REAL=*|"  REAL="*|"	REAL="*)
                val="${line#*REAL=}"
                val="${val%%#*}"
                # Strip surrounding single or double quotes and trailing whitespace
                while :; do
                  case "$val" in
                    *" "|*"	") val="${val%?}" ;;
                    *) break ;;
                  esac
                done
                case "$val" in
                  \"*\") val="${val#\"}"; val="${val%\"}" ;;
                  \'*\') val="${val#\'}"; val="${val%\'}" ;;
                esac
                PROT_REAL="$val"
                break
                ;;
            esac
          done
          ;;
      esac
    } < "$SHIM_PATH"
  fi
}

heal_one_blood_path() {
  dst="$1"

  [ -e "$dst" ] || [ -L "$dst" ] || return 0
  [ -d "$dst" ] && return 0
  [ "$dst" = "$SHIM_PATH" ] && return 0

  # Fast 0-fork steady-state check: already a symlink resolving to SHIM_PATH
  if [ -L "$dst" ] && [ "$dst" -ef "$SHIM_PATH" ]; then
    return 0
  fi

  # Protect the shim's own REAL compiler path (and its backing regular binary) against exec loops
  if [ -n "$PROT_REAL" ]; then
    [ "$dst" = "$PROT_REAL" ] && return 0
    if [ ! -L "$dst" ] && [ "$dst" -ef "$PROT_REAL" ]; then
      return 0
    fi
  fi

  # Preserve regular executable once before replacing with shim symlink
  if [ -f "$dst" ] && [ ! -L "$dst" ] && [ ! -e "${dst}.real" ]; then
    cp -p "$dst" "${dst}.real.tmp.$$" 2>/dev/null \
      && mv -f "${dst}.real.tmp.$$" "${dst}.real" 2>/dev/null \
      || rm -f "${dst}.real.tmp.$$" 2>/dev/null || true
  fi

  tmp_link="${dst}.shim.tmp.$$"
  rm -f "$tmp_link" 2>/dev/null || true
  if ln -s "$SHIM_PATH" "$tmp_link" 2>/dev/null && mv -f "$tmp_link" "$dst" 2>/dev/null; then
    log_event "repaired-symlink $dst -> $SHIM_PATH"
  else
    rm -f "$tmp_link" 2>/dev/null || true
  fi
}

heal_blood_symlinks() {
  [ -n "$SHIM_PATH" ] && [ -x "$SHIM_PATH" ] || return 0

  # Standard fixed paths
  for dst in \
    "$HOME/.blood/bin/blood" \
    "$HOME/.local/bin/blood" \
    "$HOME/.gemini/antigravity-acp/bin/blood"
  do
    heal_one_blood_path "$dst"
  done

  # Fast shell-glob discovery for private scratch installs (never recursive find)
  for dst in "$HOME"/.gemini/*/brain/*/scratch/*/bin/blood; do
    heal_one_blood_path "$dst"
  done

  # Optional extra glob patterns (space-separated)
  if [ -n "${CPU_GUARD_EXTRA_BLOOD_GLOBS:-}" ]; then
    # shellcheck disable=SC2086
    for dst in $CPU_GUARD_EXTRA_BLOOD_GLOBS; do
      heal_one_blood_path "$dst"
    done
  fi
}

# Use `ps xww` for non-root (skips ~350 root/kernel threads we cannot renice anyway); `-eww` for root
PS_FLAGS="xww"
if [ "${EUID:-}" = "0" ] || [ -w /etc/shadow ]; then
  PS_FLAGS="-eww"
fi

scan_processes() {
  self_pid="$$"

  # Single ps + single awk pass for both leak throttling and safe zombie reaping
  scan_out=$(ps "$PS_FLAGS" -o pid=,ppid=,ni=,etimes=,comm=,args= 2>/dev/null | awk \
    -v self_pid="$self_pid" \
    -v reap_on="$REAP_ENABLED" '
    {
      pid = $1; ppid = $2; ni = $3; etimes = $4; comm = $5
      if (pid == "" || pid == self_pid || ppid == self_pid) next

      # 1. Optional zombie/runaway reaper (identical safe policy; never touches agents)
      if (reap_on == "1" && (comm == "ffmpeg" || comm == "ffmpeg-real" || comm == "blood" || comm == "clang" || comm == "bloodshot" || comm == "bloodshot-real" || comm == "bandage" || comm == "bandage-real" || comm == "chrome-headless")) {
        if ((ppid + 0) == 1 && (etimes + 0) > 300) {
          printf "REAP orphan %s %s %s\n", pid, comm, etimes
          next
        }
        if ((etimes + 0) > 1200 && (comm == "ffmpeg" || comm == "ffmpeg-real" || comm == "chrome-headless")) {
          printf "REAP runaway %s %s %s\n", pid, comm, etimes
          next
        }
      }

      # 2. Non-destructive leak throttling (skip already-niced PIDs immediately)
      if (ni !~ /^-?[0-9]+$/ || (ni + 0) >= 19) next

      # Never touch core infra, router, bridges, or agent control processes
      if (comm == "cpu-guard.sh" || comm == "clot" || comm == "clot-issue" || comm == "bloodserver" || comm == "sshd" || comm == "systemd" || comm == "init" || comm == "openbot" || comm == "antigravity" || comm == "agentapi" || comm == "ps" || comm == "awk") next

      # Fast-path comm matches before parsing full args
      reason = ""
      if (comm ~ /^(blood|clang|clang-[0-9]+|lld|ld\.lld)$/) {
        reason = "blood"
      } else if (comm ~ /^(k6|wrk|hey|autocannon|ab|oha|vegeta|bombardier|drill|siege)$/) {
        reason = "bench"
      } else if (comm ~ /^(chrome|chromium|chromium-browse|chrome-headless|headless_shell|playwright|blood-browser|blood-browser-r|firefox|firefox-bin|webkit|WebKitWebProces|msedge)$/) {
        reason = "browser"
      } else if (comm ~ /^(zstd|unzstd|zstdcat|zstdmt)$/) {
        reason = "zstd"
      } else if (comm == "tar" || comm ~ /^(bun|node|deno|python|python3|python3\.[0-9]+|tsx|ts-node|sh|bash)$/) {
        args = $0
        sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]*/, "", args)
        if (args ~ /(blood-route\.min\.js|blood-route\.ts|blood-bridge\.ts|cpu-guard\.sh)/) next
        if (comm == "tar") {
          if (args ~ /(\.zst([[:space:]]|$)|--zstd|zstd|\/tmp\/)/) {
            reason = "zstd-tar"
          }
        } else {
          if (args ~ /(^|[[:space:]\/_-])(bench|benchmark|loadtest|load-test|load_test|stress)([._-][^[:space:]\/]*)?\.(ts|js|mjs|cjs|py|sh)([[:space:]]|$)/ || args ~ /(^|[[:space:]])(bun|npm|pnpm|yarn)[[:space:]]+.*([[:space:]]|^)bench([[:space:]]|$)/) {
            reason = "bench"
          } else if (args ~ /(^|[[:space:]\/])(playwright|puppeteer)([[:space:]]|$)/ || args ~ /(^|[[:space:]\/_-])e2e([._-][^[:space:]\/]*)?\.(ts|js|mjs|cjs|py)([[:space:]]|$)/) {
            reason = "browser"
          }
        }
      }

      if (reason != "") {
        printf "THROTTLE %s %s %s %s\n", reason, pid, comm, ni
      }
    }
  ')

  [ -n "$scan_out" ] || return 0

  while read -r action kind pid comm val; do
    [ -n "$action" ] || continue
    case "$action" in
      THROTTLE)
        renice -n 19 -p "$pid" >/dev/null 2>&1 || true
        if [ "$HAS_IONICE" = "1" ]; then
          ionice -c 3 -p "$pid" >/dev/null 2>&1 || true
        fi
        log_event "throttled-$kind pid=$pid comm=$comm old_ni=$val"
        ;;
      REAP)
        if kill -TERM "$pid" 2>/dev/null; then
          if kill -0 "$pid" 2>/dev/null; then
            sleep 1
            kill -KILL "$pid" 2>/dev/null || true
          fi
          log_event "reaped-$kind pid=$pid comm=$comm elapsed=${val}s"
        fi
        ;;
    esac
  done <<EOF
$scan_out
EOF
}

prune_lockdirs() {
  # shellcheck disable=SC2086
  for d in $SLOT_LOCK_GLOB; do
    [ -d "$d" ] || continue
    if [ -r "$d/pid" ]; then
      IFS= read -r lpid < "$d/pid" 2>/dev/null || lpid=""
      if [ -n "$lpid" ] && ! kill -0 "$lpid" 2>/dev/null; then
        rm -rf "$d" 2>/dev/null || true
        log_event "pruned-dead-lockdir $d (dead pid=$lpid)"
      fi
    fi
  done
}

sweep() {
  if [ "${CPU_GUARD_OFF:-0}" = "1" ] || [ -f "$CONFIG_DIR/GUARD_OFF" ]; then
    return 0
  fi
  SWEEP_NOW=""
  LOG_DIRTY=0

  heal_blood_symlinks
  scan_processes
  prune_lockdirs

  # Only check log rotation when something was written (0 forks on quiet sweeps)
  if [ "$LOG_DIRTY" = "1" ] && [ -f "$LOG" ]; then
    if [ "$(wc -l < "$LOG" 2>/dev/null || echo 0)" -gt 600 ]; then
      tail -n 400 "$LOG" > "${LOG}.tmp.$$" && mv -f "${LOG}.tmp.$$" "$LOG"
    fi
  fi
}

init_blood_paths

if [ "${1:-}" = "--once" ]; then
  sweep
  exit 0
fi

exec 8>"$LOCK"
flock -n 8 || exit 0
printf '%s\n' "$$" > "$PIDFILE"
SLEEP_PID=""
trap '[ -n "$SLEEP_PID" ] && kill "$SLEEP_PID" 2>/dev/null || true; exit 0' TERM INT
while true; do
  sweep
  sleep "$INTERVAL" 8>&- &
  SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null || true
  SLEEP_PID=""
done
