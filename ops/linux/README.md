# Linux hub queue

This compatibility patch is for the external v6 router and v4 launcher.
It keeps machine paths and worker credentials outside this repository.
Use only with these exact input files (SHA-256). The patch has no context
lines, so a different launcher or router needs a fresh review.

    30337f9808dcb8bb5bd4371141745a895c501eab1a7ad2421fdb22051220a5ca  blood
    4cb87f9880bdb8306801a331ac8ff67e80f7dc916492c5ade64ece9fe545b1fd  blood-route.ts

Copy the two originals into a private staging directory. From this directory,
with STAGE set to its absolute path, prepare and test the files there.

```sh
patch --batch -d "$STAGE" -p1 < queue.patch
install -m 755 local-gate.sh "$STAGE/local-gate.sh"
bun build "$STAGE/blood-route.ts" --target=bun --minify --outfile="$STAGE/blood-route.min.js"
./test-gate.sh "$STAGE"
./test-wait.sh "$STAGE"
```

Keep a private backup of the two inputs, the old gate and the compiled
router. Install each tested file by renaming a sibling on the same filesystem,
with the compiled router last. Restore the backups the same way to roll back.
Existing workers retain their original code.

* Exact help requests for check, test, build, bench and run go directly to
  the compiler. Arguments passed to programs still use the gate.
* Run `local-gate.sh --status` for the active and waiting counts on the
  single local Blood lock. These exclude jobs outside the gate and remote jobs.
* At a one-minute load of 8 or more, the repo and VPS slot waits share up
  to 60 seconds. Set `BLOOD_LONG_WAIT=0` for the usual 20 seconds per lock.
  A completed VPS run records the combined wait in `queueMs`.
* The existing fleet OFF switch and explicit local requests still work.
  Neither remote capacity nor the one-job local cap increases.

## v7 recovery and queue guards

Use `recovery.patch` **only on these v7 files**, independently of the v6
instructions above. The patch excludes machine-specific configuration.
Check the originals before applying the zero-context hunks. Run from
`ops/linux` with private staging copies in an absolute `STAGE` directory.

```sh
set -eu
(cd "$STAGE" && sha256sum -c - <<'SUMS'
52517c1773a1307bb575ffa4df1bcfc8f18ddb3b203bb4a9ddf0ff74cf218b96  blood-route.ts
41b3b8a172661101a6a5cc83384077c74b4810bcf4b950eeb93abd38df56bef7  blood-route.test.ts
259d1ff93c2acc08704cfba70f730b74c0165cf45d322b33c30bb899a72bdb36  auto-clean.sh
SUMS
)
patch --batch --fuzz=0 -p1 -d "$STAGE" < recovery.patch
sh -n "$STAGE/auto-clean.sh"
bun build "$STAGE/blood-route.ts" --target=bun --minify --outfile="$STAGE/blood-route.min.js"
HOME="$STAGE/test-home" bun --no-env-file "$STAGE/blood-route.test.ts"
./test-recovery.sh "$STAGE"
./test-wait.sh "$STAGE"
```

* The 480-second timer starts **after** acquiring the local lock. Local queue
  time is additional. Under contention, the last cloud reservation after
  backoff gets 5–60 seconds when the local lock has a holder and waiters.
  Its extra time shrinks as total elapsed time approaches 165 seconds.
  `BLOOD_LONG_WAIT=0` keeps the final reservation at five seconds.
  `OFF` cancels both lock searches on their next poll.
* A queued cache candidate requires a fresh input hash before replay.
  Only a per-attempt marker from the remote directory guard triggers
  workspace recovery. A failed tar stops before execution and invalidates
  the slot. Normal test diagnostics pass through.
* Background cleanup leaves remote workspaces alone. A slot number or
  directory timestamp cannot prove inactivity. Monitor disk use and review
  abandoned workspaces separately under their leases.
* Back up all three originals and the current bundle. Compare the live
  originals again before installing. Rename tested siblings on the same
  filesystem, bundle last. Restore all four backups the same way to undo.

## CPU immune system (`cpu-guard.sh`) and leak wrappers

`cpu-guard.sh` mitigates the three local CPU/IO leaks that can bypass a
blood-route balancer without ever killing active agent processes:

1. **Private `blood` installs:** self-heals the standard symlink paths
   (`$HOME/.blood/bin/blood`, `$HOME/.local/bin/blood`,
   `$HOME/.gemini/antigravity-acp/bin/blood`) plus fast shell-glob discovery of
   private installs (`$HOME/.gemini/*/brain/*/scratch/*/bin/blood`, plus
   optional `CPU_GUARD_EXTRA_BLOOD_GLOBS`), backing up regular files to `.real`
   once and atomically symlinking them to the fleet shim while protecting the
   shim's own `REAL=` compiler target against exec loops.
2. **Local benchmarks & browser e2e runs:** non-destructively applies
   `renice -n 19` + `ionice -c 3` (idle IO) to un-niced `blood`/`clang`,
   benchmark/load-test runners (`bench.ts`, `k6`, `wrk`, `hey`, `autocannon`,
   `ab`), and browser e2e processes (`chromium`, `chrome-headless`,
   `playwright`, `blood-browser`, `firefox`, `webkit`). Already-niced PIDs
   (`ni >= 19`) are skipped in one `ps` + `awk` pass.
3. **Heavy `/tmp` `zstd` / `tar` unpacks:** dynamically applies `renice 19` +
   `ionice -c 3` to running `zstd`/`unzstd`/`zstdcat`/`zstdmt` and `/tmp` or
   `.zst` `tar` processes.

Optional front-door wrappers live in `ops/linux/wrappers/`:

* `wrappers/zstd-nice.sh` — drop-in wrapper for `zstd`, `unzstd`, and `zstdcat`
  preserving `argv[0]` semantics and exact exit codes at `nice 19` + `ionice -c 3`.
* `wrappers/playwright-nice.sh` — low-priority wrapper for the `playwright` CLI.
* `wrappers/bench-gate.sh` — generic `nice 19` + `ionice -c 3` + thread-capped
  wrapper for local benchmark commands.

### Test, install, and rollback

```sh
# 1. Verify syntax and isolated unit tests (zero host side effects)
sh -n ops/linux/cpu-guard.sh ops/linux/wrappers/*.sh
./ops/linux/test-cpu-guard.sh

# 2. Back up and atomically install cpu-guard.sh (set DEST to your balancer dir)
cp -p "$DEST/cpu-guard.sh" "$DEST/cpu-guard.sh.bak"
install -m 755 ops/linux/cpu-guard.sh "$DEST/cpu-guard.sh.new"
mv -f "$DEST/cpu-guard.sh.new" "$DEST/cpu-guard.sh"

# Restart single-instance daemon (preserves flock)
if [ -f /tmp/bloodserver-cpu-guard.pid ]; then
  kill "$(cat /tmp/bloodserver-cpu-guard.pid)" 2>/dev/null || true
fi
nohup "$DEST/cpu-guard.sh" >/dev/null 2>&1 </dev/null &

# 3. Optional zstd / unzstd / zstdcat wrappers in ~/.local/bin
install -m 755 ops/linux/wrappers/zstd-nice.sh "$HOME/.local/bin/zstd.new"
mv -f "$HOME/.local/bin/zstd.new" "$HOME/.local/bin/zstd"
ln -s "$HOME/.local/bin/zstd" "$HOME/.local/bin/unzstd.new" && mv -f "$HOME/.local/bin/unzstd.new" "$HOME/.local/bin/unzstd"
ln -s "$HOME/.local/bin/zstd" "$HOME/.local/bin/zstdcat.new" && mv -f "$HOME/.local/bin/zstdcat.new" "$HOME/.local/bin/zstdcat"
```

* **Off switches:** `CPU_GUARD_OFF=1` or `touch ~/.config/bloodserver/GUARD_OFF`
  pauses `cpu-guard.sh`; `GATE_UNRESTRICTED=1`, `ZSTD_UNRESTRICTED=1`,
  `PLAYWRIGHT_UNRESTRICTED=1`, or `touch ~/.config/bloodserver/GATE_OFF` bypasses
  the wrappers immediately.
* **Rollback:** `mv -f "$DEST/cpu-guard.sh.bak" "$DEST/cpu-guard.sh"` and
  restart the daemon; remove `$HOME/.local/bin/{zstd,unzstd,zstdcat}` (or
  restore any backed-up `playwright` symlink).

## Parameterized MIT fleet router (`blood-route.ts` v7.1)

`ops/linux/blood-route.ts` (split across `blood-route-{common,scope,cache,slots,cloud,mac}.ts`)
is the clean, MIT-licensed fleet router with zero hardcoded host IPs, user paths,
or machine names. It reads worker configuration from `$BLOODSERVER_CONFIG_DIR/fleet.json`
(default `~/.config/bloodserver/fleet.json`), env overrides (`BLOODSERVER_CLOUD_HOST`,
`BLOODSERVER_CLOUD_KEY`, `BLOODSERVER_CLOUD_WORK_ROOT`, `BLOODSERVER_MAC_NODES`,
`BLOOD_REAL_BIN`), and live `*.sock` + `*.state.json` pairs in `$BLOODSERVER_STATE_DIR`.

Key v7.1 capabilities:

* **Mac tar hygiene & 180s test timeout:** 24 MiB ceiling, 32 MiB buffer, excludes
  `.cache`, `dist`, `*.sqlite*`, `*.db*`, and media/archive artifacts.
* **Cloud VPS self-healing:** retries once on fresh non-multiplexed SSH on exit 255,
  and self-heals once (`clearSlotState` + `mkdir -p` + full `rsync`) when the
  pre-launch directory guard reports a pruned warm slot.
* **`clangReady` Mac selection & 45s transient backoff:** prevents non-clang Macs
  from shadowing clang-ready Macs on `blood test` and retries remote capacity drops
  under hub load or `local-gate.sh` contention.
* **`--slot` verdict normalization & fixture-aware scoping:** strips `--slot`,
  canonicalizes targets, unions matching `clot.json` test step `inputs` (files &
  directories, deduplicated via `collapseScopePrefixes`), and conservatively falls
  back to a full workspace key for `.Fs` test packages without explicit `clot.json`
  step inputs.
* **Explicit env opt-out propagation:** forwards `BLOOD_NO_VERDICT_CACHE=1` and
  `BLOOD_TEST_*` flags into Cloud `export` commands and Mac bridge `payload.env`,
  skipping legacy Mac workers that do not advertise `envForwarding: true`.

### Test, bundle, and atomic deploy

```sh
# 1. Run isolated unit tests + compiled bundle verification
chmod +x ops/linux/test-route-v7.sh
./ops/linux/test-route-v7.sh

# 2. Bundle and atomically install into DEST (back up existing files first!)
cp -p "$DEST/blood-route.min.js" "$DEST/blood-route.min.js.bak"
for f in blood-route.ts blood-route-common.ts blood-route-scope.ts blood-route-cache.ts \
         blood-route-slots.ts blood-route-cloud.ts blood-route-mac.ts blood-route.test.ts; do
  install -m 755 "ops/linux/$f" "$DEST/$f.new"
  mv -f "$DEST/$f.new" "$DEST/$f"
done
bun build "$DEST/blood-route.ts" --target=bun --minify --outfile="$DEST/blood-route.min.js.new"
chmod 755 "$DEST/blood-route.min.js.new"
mv -f "$DEST/blood-route.min.js.new" "$DEST/blood-route.min.js"
```
