#!/bin/sh
# Run from any directory. Keep both the locks and off-switch private.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp
unset GATE_UNRESTRICTED GATE_TIMEOUT_SEC
sed "s|/tmp/bloodserver-gate-|$tmp/gate-|g" "$(dirname "$0")/local-gate.sh" > "$tmp/gate"
chmod +x "$tmp/gate"
cd "$tmp"

# Observe the timer at launch without actually waiting eight minutes.
cat > timeout <<'PROBE'
#!/bin/sh
set -eu
[ "$1" = --kill-after=15s ]
# The job already owns the first slot, via the parent only.
if flock -n gate-blood-0.lock true; then exit 90; fi
if readlink /proc/$$/fd/* | grep -q gate-blood; then exit 91; fi
printf '%s\n' "$2"
shift 2
exec "$@"
PROBE
chmod +x timeout
for slots in 1 2; do
  (
    export PATH="$tmp:$PATH"
    [ "$(./gate blood "$slots" true)" = 480s ]
    [ "$(GATE_TIMEOUT_SEC=-1 ./gate blood "$slots" true)" = 480s ]
    [ "$(GATE_TIMEOUT_SEC=17 ./gate blood "$slots" true)" = 17s ]
    [ "$(GATE_TIMEOUT_SEC=0 ./gate blood "$slots" echo off)" = off ]
  )

  rc=0
  GATE_TIMEOUT_SEC=1 ./gate blood "$slots" sleep 3 || rc=$?
  [ "$rc" = 124 ]
  flock -n gate-blood-0.lock true
  rc=0
  ./gate blood "$slots" sh -c 'exit 47' || rc=$?
  [ "$rc" = 47 ]
done
printf '%s\n' 'gate timer checks passed'
