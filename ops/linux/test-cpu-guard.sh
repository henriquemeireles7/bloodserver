#!/bin/sh
# Self-contained test suite for ops/linux/cpu-guard.sh and ops/linux/wrappers/*.sh.
# Uses isolated temp HOME/state/lock paths and synthetic disposable processes.
# Never touches live host state or kills unrelated processes.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
GUARD="$SCRIPT_DIR/cpu-guard.sh"
ZSTD_WRAP="$SCRIPT_DIR/wrappers/zstd-nice.sh"
PW_WRAP="$SCRIPT_DIR/wrappers/playwright-nice.sh"
BENCH_WRAP="$SCRIPT_DIR/wrappers/bench-gate.sh"

# 1. POSIX syntax checks
sh -n "$GUARD"
sh -n "$ZSTD_WRAP"
sh -n "$PW_WRAP"
sh -n "$BENCH_WRAP"

TMP=$(mktemp -d /tmp/test-cpu-guard.XXXXXX)
PIDS=""
cleanup() {
  for p in $PIDS; do
    kill -KILL "$p" 2>/dev/null || true
  done
  rm -rf "$TMP"
}
trap cleanup EXIT

HAS_IONICE=0
command -v ionice >/dev/null 2>&1 && HAS_IONICE=1

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_eq() {
  got="$1"
  want="$2"
  msg="$3"
  if [ "$got" != "$want" ]; then
    fail "$msg (got='$got', want='$want')"
  fi
}

export HOME="$TMP/home"
export BLOODSERVER_CONFIG_DIR="$TMP/config"
export BLOODSERVER_STATE_DIR="$TMP/state"
export CPU_GUARD_LOG="$TMP/state/cpu-guard.log"
export CPU_GUARD_LOCK="$TMP/guard.lock"
export CPU_GUARD_PIDFILE="$TMP/guard.pid"
export CPU_GUARD_SLOT_LOCK_GLOB="$TMP/slot-*.lockdir"
export CPU_GUARD_REAP=0
unset CPU_GUARD_OFF GATE_UNRESTRICTED ZSTD_UNRESTRICTED PLAYWRIGHT_UNRESTRICTED

mkdir -p "$HOME/.blood/bin" \
         "$HOME/.local/bin" \
         "$HOME/.gemini/antigravity-acp/bin" \
         "$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin" \
         "$HOME/.gemini/antigravity-acp/brain/agent-b/scratch/custom-blood/bin" \
         "$HOME/.gemini/antigravity-acp/brain/agent-b/scratch/custom-blood/default" \
         "$HOME/.gemini/antigravity-acp/brain/shim-real/scratch/blood-install/bin" \
         "$HOME/.gemini/antigravity-acp/brain/shim-real/scratch/blood-install/default" \
         "$TMP/extra/pkg1/bin" \
         "$TMP/bin" \
         "$BLOODSERVER_CONFIG_DIR" \
         "$BLOODSERVER_STATE_DIR"

# Protected REAL compiler referenced by the shim (must NEVER be relinked into an exec loop!)
PROT_REAL_BIN="$HOME/.gemini/antigravity-acp/brain/shim-real/scratch/blood-install/default/blood"
PROT_REAL_LINK="$HOME/.gemini/antigravity-acp/brain/shim-real/scratch/blood-install/bin/blood"
cat > "$PROT_REAL_BIN" <<'EOF'
#!/bin/sh
printf 'REAL_BLOOD %s\n' "$*"
EOF
chmod +x "$PROT_REAL_BIN"
ln -s ../default/blood "$PROT_REAL_LINK"

# Fake balancer shim whose REAL points to PROT_REAL_LINK
SHIM="$TMP/bin/blood-shim"
cat > "$SHIM" <<EOF
#!/bin/sh
REAL="$PROT_REAL_LINK"
printf 'SHIM_ROUTED %s\n' "\$*"
EOF
chmod +x "$SHIM"
export CPU_GUARD_BLOOD_SHIM="$SHIM"

# Overwritten standard paths + private installs
for f in \
  "$HOME/.blood/bin/blood" \
  "$HOME/.local/bin/blood" \
  "$HOME/.gemini/antigravity-acp/bin/blood" \
  "$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin/blood" \
  "$TMP/extra/pkg1/bin/blood"
do
  cat > "$f" <<'EOF'
#!/bin/sh
printf 'UNSHIMMED_PRIVATE %s\n' "$*"
EOF
  chmod +x "$f"
done

# Private symlink install (agent-b)
cat > "$HOME/.gemini/antigravity-acp/brain/agent-b/scratch/custom-blood/default/blood" <<'EOF'
#!/bin/sh
printf 'UNSHIMMED_LINK %s\n' "$*"
EOF
chmod +x "$HOME/.gemini/antigravity-acp/brain/agent-b/scratch/custom-blood/default/blood"
ln -s ../default/blood "$HOME/.gemini/antigravity-acp/brain/agent-b/scratch/custom-blood/bin/blood"

# Verify Leak 1 BEFORE guard: private install runs unshimmed
before_out=$("$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin/blood" check)
assert_eq "$before_out" "UNSHIMMED_PRIVATE check" "Leak 1 before guard should run raw"

# Test off-switches block repair
CPU_GUARD_OFF=1 "$GUARD" --once
[ ! -L "$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin/blood" ] || fail "CPU_GUARD_OFF=1 should skip sweep"

touch "$BLOODSERVER_CONFIG_DIR/GUARD_OFF"
"$GUARD" --once
[ ! -L "$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin/blood" ] || fail "GUARD_OFF file should skip sweep"
rm -f "$BLOODSERVER_CONFIG_DIR/GUARD_OFF"

# Run guard with extra glob
CPU_GUARD_EXTRA_BLOOD_GLOBS="$TMP/extra/*/bin/blood" "$GUARD" --once

# Verify Leak 1 AFTER guard: all standard + private installs route through shim
for f in \
  "$HOME/.blood/bin/blood" \
  "$HOME/.local/bin/blood" \
  "$HOME/.gemini/antigravity-acp/bin/blood" \
  "$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin/blood" \
  "$HOME/.gemini/antigravity-acp/brain/agent-b/scratch/custom-blood/bin/blood" \
  "$TMP/extra/pkg1/bin/blood"
do
  [ -L "$f" ] || fail "expected symlink at $f"
  assert_eq "$(readlink "$f")" "$SHIM" "symlink target for $f"
  assert_eq "$("$f" check)" "SHIM_ROUTED check" "routed output for $f"
done

# Regular file backup preserved
[ -x "$HOME/.gemini/antigravity-acp/brain/agent-a/scratch/blood-install/bin/blood.real" ] || fail "regular private binary backup .real missing"

# Protected REAL path MUST NOT be relinked (prevents exec loop!)
assert_eq "$(readlink "$PROT_REAL_LINK")" "../default/blood" "shim REAL target must be protected from self-loop"
assert_eq "$("$PROT_REAL_LINK" --version)" "REAL_BLOOD --version" "protected REAL must remain runnable"

# Idempotency check: second sweep logs zero new symlink repairs
lines_before=$(wc -l < "$CPU_GUARD_LOG")
CPU_GUARD_EXTRA_BLOOD_GLOBS="$TMP/extra/*/bin/blood" "$GUARD" --once
lines_after=$(wc -l < "$CPU_GUARD_LOG")
assert_eq "$lines_after" "$lines_before" "second sweep should be idempotent for symlinks"

# 2. Leak 2 & Leak 3 dynamic throttling tests (NEVER kill processes!)
# Create synthetic scripts named bench.ts, e2e.ts, and a normal agent script inside a directory with "-bench-" in its path
mkdir -p "$TMP/wt-bench-dir"
cat > "$TMP/bench.ts" <<'EOF'
#!/bin/sh
sleep 30
EOF
cat > "$TMP/e2e.ts" <<'EOF'
#!/bin/sh
sleep 30
EOF
cat > "$TMP/wt-bench-dir/agent-worker.sh" <<'EOF'
#!/bin/sh
sleep 30
EOF

# Launch synthetic Leak 2a (bench.ts), Leak 2b (e2e.ts), Leak 3 (tar with /tmp/.zst), and normal agent process
sh "$TMP/bench.ts" &
BENCH_PID=$!
PIDS="$PIDS $BENCH_PID"

python3 -c 'import time, sys; time.sleep(30)' "$TMP/e2e.ts" &
E2E_PID=$!
PIDS="$PIDS $E2E_PID"

# Synthetic tar-like process matching /tmp/...zst via real tar reading from a FIFO so comm=tar
mkfifo "$TMP/fake.tar.zst"
tar -xf "$TMP/fake.tar.zst" -C "$TMP" >/dev/null 2>&1 &
TAR_PID=$!
PIDS="$PIDS $TAR_PID"

sh "$TMP/wt-bench-dir/agent-worker.sh" &
AGENT_PID=$!
PIDS="$PIDS $AGENT_PID"

# Small yield so processes exec into final comm/args
sleep 0.2

bench_ni_before=$(ps -o ni= -p "$BENCH_PID" | tr -d ' ')
e2e_ni_before=$(ps -o ni= -p "$E2E_PID" | tr -d ' ')
tar_ni_before=$(ps -o ni= -p "$TAR_PID" | tr -d ' ')
agent_ni_before=$(ps -o ni= -p "$AGENT_PID" | tr -d ' ')

[ "$bench_ni_before" -lt 19 ] || fail "expected bench process ni < 19 before guard (got $bench_ni_before)"
[ "$e2e_ni_before" -lt 19 ] || fail "expected e2e process ni < 19 before guard (got $e2e_ni_before)"
[ "$tar_ni_before" -lt 19 ] || fail "expected tar process ni < 19 before guard (got $tar_ni_before)"

"$GUARD" --once

# Verify ALL processes are STILL ALIVE (never killed!)
kill -0 "$BENCH_PID" 2>/dev/null || fail "bench process was killed!"
kill -0 "$E2E_PID" 2>/dev/null || fail "e2e process was killed!"
kill -0 "$TAR_PID" 2>/dev/null || fail "tar process was killed!"
kill -0 "$AGENT_PID" 2>/dev/null || fail "agent process was killed!"

# Verify throttled targets now have nice 19 (+ idle IO if ionice present)
assert_eq "$(ps -o ni= -p "$BENCH_PID" | tr -d ' ')" "19" "bench.ts should be reniced to 19"
assert_eq "$(ps -o ni= -p "$E2E_PID" | tr -d ' ')" "19" "e2e.ts should be reniced to 19"
assert_eq "$(ps -o ni= -p "$TAR_PID" | tr -d ' ')" "19" "tar /tmp/*.zst should be reniced to 19"
assert_eq "$(ps -o ni= -p "$AGENT_PID" | tr -d ' ')" "$agent_ni_before" "normal agent process must NOT be throttled"

if [ "$HAS_IONICE" = "1" ]; then
  case "$(ionice -p "$BENCH_PID")" in *idle*) ;; *) fail "bench.ts ionice not idle: $(ionice -p "$BENCH_PID")" ;; esac
  case "$(ionice -p "$E2E_PID")" in *idle*) ;; *) fail "e2e.ts ionice not idle: $(ionice -p "$E2E_PID")" ;; esac
  case "$(ionice -p "$TAR_PID")" in *idle*) ;; *) fail "tar ionice not idle: $(ionice -p "$TAR_PID")" ;; esac
fi

# Verify second sweep does NOT re-throttle already-niced PIDs (zero redundant log entries)
lines_before=$(wc -l < "$CPU_GUARD_LOG")
"$GUARD" --once
lines_after=$(wc -l < "$CPU_GUARD_LOG")
assert_eq "$lines_after" "$lines_before" "already-niced PIDs should be skipped on subsequent sweeps"

# 3. Stale slot lockdir pruning
mkdir -p "$TMP/slot-dead.lockdir" "$TMP/slot-live.lockdir"
printf '99999999\n' > "$TMP/slot-dead.lockdir/pid"
printf '%s\n' "$AGENT_PID" > "$TMP/slot-live.lockdir/pid"
"$GUARD" --once
[ ! -d "$TMP/slot-dead.lockdir" ] || fail "dead slot lockdir should be pruned"
[ -d "$TMP/slot-live.lockdir" ] || fail "live slot lockdir must NOT be pruned"

# 4. Wrapper tests: zstd-nice.sh (zstd, unzstd, zstdcat), playwright-nice.sh, bench-gate.sh
mkdir -p "$TMP/wrapbin"
ln -s "$ZSTD_WRAP" "$TMP/wrapbin/zstd"
ln -s "$ZSTD_WRAP" "$TMP/wrapbin/unzstd"
ln -s "$ZSTD_WRAP" "$TMP/wrapbin/zstdcat"

# Stub binary to verify nice=19 + ionice=idle + off switches + exit codes
cat > "$TMP/probe" <<'EOF'
#!/bin/sh
ni=$(ps -o ni= -p $$ | tr -d ' ')
io=$(ionice -p $$ 2>/dev/null || echo "none")
printf 'ni=%s io=%s args=%s\n' "$ni" "$io" "$*"
EOF
chmod +x "$TMP/probe"

probe_out=$(ZSTD_REAL="$TMP/probe" "$TMP/wrapbin/zstd" -f /tmp/x.zst)
case "$probe_out" in *"ni=19"*) ;; *) fail "zstd wrapper did not nice 19: $probe_out" ;; esac
if [ "$HAS_IONICE" = "1" ]; then
  case "$probe_out" in *"idle"*) ;; *) fail "zstd wrapper did not ionice idle: $probe_out" ;; esac
fi

# Off-switch bypass on zstd wrapper
cur_ni=$(ps -o ni= -p $$ | tr -d ' ')
bypass_out=$(GATE_UNRESTRICTED=1 ZSTD_REAL="$TMP/probe" "$TMP/wrapbin/zstd" -f /tmp/x.zst)
case "$bypass_out" in *"ni=$cur_ni"*) ;; *) fail "GATE_UNRESTRICTED=1 did not bypass zstd wrapper: $bypass_out" ;; esac

# Real zstd / unzstd / zstdcat roundtrip & exit code preservation (when /usr/bin/zstd exists)
if [ -x /usr/bin/zstd ]; then
  printf 'bloodserver-zstd-roundtrip-payload-12345\n' > "$TMP/payload.txt"
  "$TMP/wrapbin/zstd" -q -f "$TMP/payload.txt" -o "$TMP/payload.txt.zst"
  [ -f "$TMP/payload.txt.zst" ] || fail "zstd wrapper failed to compress"
  cat_out=$("$TMP/wrapbin/zstdcat" "$TMP/payload.txt.zst")
  assert_eq "$cat_out" "bloodserver-zstd-roundtrip-payload-12345" "zstdcat wrapper roundtrip mismatch"
  rm -f "$TMP/payload.txt"
  "$TMP/wrapbin/unzstd" -q -f "$TMP/payload.txt.zst" -o "$TMP/payload.out"
  assert_eq "$(cat "$TMP/payload.out")" "bloodserver-zstd-roundtrip-payload-12345" "unzstd wrapper roundtrip mismatch"
  rc=0
  "$TMP/wrapbin/zstd" -q "$TMP/does-not-exist.bin" 2>/dev/null || rc=$?
  [ "$rc" -ne 0 ] || fail "zstd wrapper must preserve non-zero exit code"
fi

# playwright-nice.sh wrapper
pw_out=$(PLAYWRIGHT_REAL="$TMP/probe" "$PW_WRAP" test)
case "$pw_out" in *"ni=19"*) ;; *) fail "playwright wrapper did not nice 19: $pw_out" ;; esac
pw_off=$(PLAYWRIGHT_UNRESTRICTED=1 PLAYWRIGHT_REAL="$TMP/probe" "$PW_WRAP" test)
case "$pw_off" in *"ni=$cur_ni"*) ;; *) fail "PLAYWRIGHT_UNRESTRICTED=1 did not bypass wrapper: $pw_off" ;; esac

# bench-gate.sh wrapper
bg_out=$("$BENCH_WRAP" "$TMP/probe" bench.ts)
case "$bg_out" in *"ni=19"*) ;; *) fail "bench-gate wrapper did not nice 19: $bg_out" ;; esac
bg_rc=0
"$BENCH_WRAP" sh -c 'exit 42' || bg_rc=$?
assert_eq "$bg_rc" "42" "bench-gate must preserve exit code"

printf 'cpu-guard checks passed\n'
