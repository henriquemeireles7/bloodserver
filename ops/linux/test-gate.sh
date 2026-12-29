#!/bin/sh
# Usage: test-gate.sh <staged shim directory>. No real jobs or live locks.
set -eu
src=${1:?pass the directory containing the patched blood shim}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp BLOOD_FORCE_LOCAL=1
unset BLOOD_UNRESTRICTED GATE_UNRESTRICTED
sed "s|/tmp/bloodserver-gate-|$tmp/gate-|g" "$src/local-gate.sh" > "$tmp/gate"
sed "s|^REAL=.*|REAL=$tmp/compiler|;s|^GATE=.*|GATE=$tmp/gate|" "$src/blood" > "$tmp/blood"
cat > "$tmp/compiler" <<'STUB'
#!/bin/sh
printf '%s\n' "${BLOOD_JOBS:-help} $*"
STUB
chmod +x "$tmp/gate" "$tmp/blood" "$tmp/compiler"
unset BLOOD_JOBS
cd "$tmp"
[ "$(./gate --status)" = '{"active":0,"waiting":0}' ]
exec 7>gate-blood-0.lock
flock 7
for verb in check test build bench run; do
  for flag in --help -h; do
    [ "$(timeout 2 ./blood "$verb" "$flag" 7>&-)" = "help $verb $flag" ]
  done
done
timeout 8 ./blood run app -- --help 7>&- >out &
child=$!
timeout 5 sh -ec 'until ./gate --status | grep -q "\"waiting\":1}"; do :; done'
[ ! -s out ]
flock -u 7
exec 7>&-
wait "$child"
[ "$(cat out)" = "1 run app -- --help" ]
[ "$(./blood test --help more)" = "1 test --help more" ]
[ "$(./gate --status)" = '{"active":0,"waiting":0}' ]
[ "$(BLOOD_JOBS=8 ./gate tools 1 ./compiler check)" = "2 check" ]
[ "$(./gate media 2 ./compiler test)" = "2 test" ]
rc=0
./gate blood 1 sh -c 'exit 47' || rc=$?
[ "$rc" = 47 ]
for bad in 0 -2 NaN 01; do
  rc=0
  ./gate blood "$bad" true || rc=$?
  [ "$rc" = 64 ]
done
# No child inherits the open lock descriptor.
./gate blood 1 sh -ec '! readlink /proc/$$/fd/* | grep -q gate-blood'
# Deduplicate transient /proc/locks repeats (same PID, lock handoff, active+waiting overlap).
: > "$tmp/gate-blood-0.lock"
devino=$(stat -Lc '%Hd %Ld %i' "$tmp/gate-blood-0.lock")
lock_key=$(printf '%02x:%02x:%s' $devino)
sed "s|/proc/locks|$tmp/fake-locks|g" "$tmp/gate" > "$tmp/gate-locks"
chmod +x "$tmp/gate-locks"
cat > "$tmp/fake-locks" <<EOF
1: POSIX  ADVISORY  READ  11111 $lock_key 0 EOF
2: FLOCK  ADVISORY  WRITE 20001 $lock_key 0 EOF
3: FLOCK  ADVISORY  WRITE 20001 $lock_key 0 EOF
4: FLOCK  ADVISORY  WRITE 20002 $lock_key 0 EOF
4: -> FLOCK  ADVISORY  WRITE 20002 $lock_key 0 EOF
4:  -> FLOCK  ADVISORY  WRITE 30001 $lock_key 0 EOF
4:   -> FLOCK  ADVISORY  WRITE 30001 $lock_key 0 EOF
4:    -> FLOCK  ADVISORY  WRITE 30002 $lock_key 0 EOF
5: FLOCK  ADVISORY  WRITE 99999 00:00:999999 0 EOF
EOF
[ "$(./gate-locks --status)" = '{"active":1,"waiting":2}' ]
cat > "$tmp/fake-locks" <<EOF
1: FLOCK  ADVISORY  READ  40001 $lock_key 0 EOF
2: FLOCK  ADVISORY  READ  40001 $lock_key 0 EOF
3: FLOCK  ADVISORY  READ  40002 $lock_key 0 EOF
EOF
[ "$(./gate-locks --status)" = '{"active":2,"waiting":0}' ]
printf '%s\n' 'gate checks passed'
