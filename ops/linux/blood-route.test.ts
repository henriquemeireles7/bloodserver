#!/usr/bin/env bun
/**
 * Automated self-test for blood-route.ts (v7.1) covering all fleet bottleneck & reliability fixes:
 *   1. Mac tar exclusions + 24 MB ceiling + 32 MB maxBuffer + 180s test timeout
 *   2. Cloud `slot pruned remotely` self-heal ONCE (clearSlotState + mkdir -p + full rsync + retry)
 *   3. Cloud `cloud transport dropped` (SSH exit 255) retry ONCE on fresh non-multiplexed SSH
 *   4. Mac selection (`clangReady` required inside `selectReadyMac` for `test`, relaxed load/CPU guard)
 *      + `local-gate.sh` busy detection + 45s transient-capacity backoff-retry gating
 *   5. `verdict-cache` `--slot` stripping & path canonicalization across worktrees (positive + negative)
 *   6. `BLOOD_NO_VERDICT_CACHE=1` & `BLOOD_TEST_*` env propagation on BOTH Cloud & Mac workers + legacy Mac guard
 *   7. Scoped verdict cache fixture inputs (`clot.json` union, `.Fs` conservative fallback, prefix deduplication)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BACKOFF_RETRY_BUDGET_MS,
	buildCloudExecCmd,
	buildMacJobPayload,
	buildMacTestTarArgs,
	collapseScopePrefixes,
	collectForwardedBloodEnv,
	computeContentHashes,
	discoverMacNodes,
	executeCloudWithRecovery,
	getCloudConfig,
	isCacheableCommand,
	isLocalGateBusy,
	isTransientCapacityReason,
	MAC_TAR_MAX_BUFFER,
	MAC_TAR_MAX_BYTES,
	MAC_TEST_TAR_EXCLUDES,
	MAC_TEST_TIMEOUT_MS,
	normalizedCacheArgs,
	parseProcLocksStatus,
	resolveHashScopePrefixes,
	selectReadyMac,
	shouldBackoffRetry,
	sshFreshArgs,
} from "./blood-route.ts";

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`PASS: ${name}`);
}

// ============================================================================
// Fix 1: Mac tar exclusions, 24 MB ceiling, 32 MB maxBuffer, 180s timeout
// ============================================================================
test("Fix 1: tar constants and required exclusions", () => {
	assert.equal(MAC_TAR_MAX_BYTES, 24 * 1024 * 1024);
	assert.equal(MAC_TAR_MAX_BUFFER, 32 << 20);
	assert.equal(MAC_TEST_TIMEOUT_MS, 180_000);
	for (const required of [
		".git", ".blood", "build", "target", "node_modules", ".cache", "dist",
		".env", ".env.*", "*.key", "*.pem", "*.sqlite*", "*.db", "*.db-wal",
		"*.db-shm", "*.mp4", "*.mov", "*.mkv", "*.wav", "*.zip", "*.tar*",
	]) {
		assert.ok(MAC_TEST_TAR_EXCLUDES.includes(required), `missing exclude: ${required}`);
	}
	const tarArgs = buildMacTestTarArgs();
	assert.equal(tarArgs[0], "-czf");
	assert.equal(tarArgs[1], "-");
	assert.ok(tarArgs.includes("--exclude=.cache"));
	assert.ok(tarArgs.includes("--exclude=*.sqlite*"));
	assert.ok(tarArgs.includes("--exclude=*.mp4"));
});

test("Fix 1: real tar excludes bloated artifacts while keeping source & text fixtures", () => {
	const dir = mkdtempSync(join(tmpdir(), "br-tar-test-"));
	try {
		mkdirSync(join(dir, ".cache"), { recursive: true });
		mkdirSync(join(dir, "dist"), { recursive: true });
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "main.blood"), "fn main() {}\n");
		writeFileSync(join(dir, "fixture.json"), '{"ok":true}\n');
		const junk = Buffer.alloc(128 * 1024, 0x41);
		for (const rel of [
			".cache/binary", "dist/bundle.js", "dev.sqlite3", "dev.db", "dev.db-wal",
			"dev.db-shm", "clip.mp4", "clip.mov", "clip.mkv", "audio.wav", "archive.zip", "dump.tar.gz",
		]) {
			writeFileSync(join(dir, rel), junk);
		}

		const res = spawnSync("tar", buildMacTestTarArgs(), { cwd: dir, maxBuffer: MAC_TAR_MAX_BUFFER });
		assert.equal(res.status, 0);
		assert.ok(res.stdout.length < 4096, `tar should be tiny without excluded artifacts, got ${res.stdout.length}`);

		const list = spawnSync("tar", ["-tzf", "-"], { input: res.stdout, encoding: "utf8" });
		assert.equal(list.status, 0);
		const entries = list.stdout.trim().split("\n");
		assert.ok(entries.some((e) => e.endsWith("src/main.blood")), "source file kept");
		assert.ok(entries.some((e) => e.endsWith("fixture.json")), "text fixture kept");
		for (const banned of [".cache", "dist", "sqlite", ".db", ".mp4", ".mov", ".mkv", ".wav", ".zip", ".tar"]) {
			assert.ok(!entries.some((e) => e.includes(banned)), `excluded pattern leaked into tar: ${banned}`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ============================================================================
// Fix 2 & Fix 3: Cloud slot-pruned self-heal + fresh-SSH 255 retry
// ============================================================================
function absentSlot(cmd: string) {
	const match = /echo '(BS_SLOT_MISSING_[0-9a-f]{32})' >&2; exit 75/.exec(cmd);
	assert.ok(match);
	return { status: 75, signal: null, stdout: "", stderr: match[1] + "\n" };
}

test("Fix 2 (positive): slot pruned remotely self-heals ONCE with clearSlot + mkdir + rsync + re-exec", () => {
	let execCalls = 0, mkdirCalls = 0, rsyncCalls = 0, clearCalls = 0;
	const out = executeCloudWithRecovery({
		host: "ci@test",
		remoteDir: "/srv/ci/blood-work/warm/demo-slot-0",
		baseExecCmd: "cd /srv/ci/blood-work/warm/demo-slot-0 && blood test",
		remoteCmd: "cd /srv/ci/blood-work/warm/demo-slot-0 && blood test",
		initialSshArgs: ["-o", "ControlMaster=auto"],
		freshSshArgs: sshFreshArgs("/tmp/fake.key"),
		syncSkipped: true,
		inlineTarBuf: null,
		syncMode: "skip",
		execSsh: (_sArgs, cmd, stdinBuf) => {
			execCalls++;
			assert.equal(stdinBuf, null);
			if (execCalls === 1) return absentSlot(cmd);
			assert.equal(cmd, "cd /srv/ci/blood-work/warm/demo-slot-0 && blood test");
			return { status: 0, signal: null, stdout: "ok: 42 tests passed\n", stderr: "" };
		},
		mkdirRemote: () => { mkdirCalls++; return { status: 0, signal: null, stdout: "", stderr: "" }; },
		fullRsync: () => { rsyncCalls++; return { ok: true, status: 0, ms: 25 }; },
		onClearSlot: () => { clearCalls++; },
	});

	assert.equal(out.fatalReason, null);
	assert.equal(out.run.status, 0);
	assert.equal(out.slotHealed, true);
	assert.equal(out.syncMode, "self-heal-rsync");
	assert.equal(out.syncSkipped, false);
	assert.equal(out.syncMsAdded, 25);
	assert.equal(clearCalls, 1);
	assert.equal(mkdirCalls, 1);
	assert.equal(rsyncCalls, 1);
	assert.equal(execCalls, 2);
});

test("Fix 2 (negative): slot pruned remotely does NOT infinite-loop if heal rsync fails", () => {
	let execCalls = 0, clearCalls = 0;
	const out = executeCloudWithRecovery({
		host: "ci@test",
		remoteDir: "/srv/ci/blood-work/warm/demo-slot-0",
		baseExecCmd: "blood test",
		remoteCmd: "tar -xf - && blood test",
		initialSshArgs: ["-o", "ControlMaster=auto"],
		freshSshArgs: sshFreshArgs("/tmp/fake.key"),
		syncSkipped: false,
		inlineTarBuf: Buffer.from("tarbytes"),
		syncMode: "inline-tar(1)",
		execSsh: (_args, cmd) => { execCalls++; return absentSlot(cmd); },
		mkdirRemote: () => ({ status: 0, signal: null, stdout: "", stderr: "" }),
		fullRsync: () => ({ ok: false, status: 255, ms: 10 }),
		onClearSlot: () => { clearCalls++; },
	});
	assert.ok(out.fatalReason?.includes("slot pruned remotely; heal rsync failed"));
	assert.equal(execCalls, 1);
	assert.equal(clearCalls, 2);
});

test("Fix 2 (negative): normal non-zero test error on fresh rsync does NOT trigger slot heal", () => {
	let rsyncCalls = 0;
	const out = executeCloudWithRecovery({
		host: "ci@test",
		remoteDir: "/srv/ci/blood-work/warm/demo-slot-0",
		baseExecCmd: "blood test",
		remoteCmd: "blood test",
		initialSshArgs: ["-o", "ControlMaster=auto"],
		freshSshArgs: sshFreshArgs("/tmp/fake.key"),
		syncSkipped: false,
		inlineTarBuf: null,
		syncMode: "rsync",
		execSsh: () => ({ status: 1, signal: null, stdout: "", stderr: "test assertion: No such file or directory" }),
		mkdirRemote: () => ({ status: 0, signal: null, stdout: "", stderr: "" }),
		fullRsync: () => { rsyncCalls++; return { ok: true, status: 0, ms: 1 }; },
		onClearSlot: () => {},
	});
	assert.equal(out.fatalReason, null);
	assert.equal(out.slotHealed, false);
	assert.equal(rsyncCalls, 0);
	assert.equal(out.run.status, 1);
});

test("Fix 3 (positive): SSH exit 255 retries ONCE on fresh non-multiplexed SSH and succeeds", () => {
	const seenArgs: string[][] = [];
	const fresh = sshFreshArgs("/tmp/fake.key");
	assert.ok(fresh.includes("ControlMaster=no"));
	assert.ok(fresh.includes("ControlPath=none"));

	const out = executeCloudWithRecovery({
		host: "ci@test",
		remoteDir: "/srv/ci/blood-work/warm/demo-slot-1",
		baseExecCmd: "blood test",
		remoteCmd: "tar -xf - && blood test",
		initialSshArgs: ["-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/mux"],
		freshSshArgs: fresh,
		syncSkipped: false,
		inlineTarBuf: Buffer.from("delta"),
		syncMode: "inline-tar(1)",
		execSsh: (sArgs) => {
			seenArgs.push(sArgs);
			if (seenArgs.length === 1) return { status: 255, signal: null, stdout: "", stderr: "Connection closed" };
			return { status: 0, signal: null, stdout: "ok\n", stderr: "" };
		},
		mkdirRemote: () => ({ status: 0, signal: null, stdout: "", stderr: "" }),
		fullRsync: () => ({ ok: true, status: 0, ms: 0 }),
		onClearSlot: () => {},
	});
	assert.equal(out.fatalReason, null);
	assert.equal(out.transportRetried, true);
	assert.equal(out.run.status, 0);
	assert.equal(seenArgs.length, 2);
	assert.ok(seenArgs[0]!.includes("ControlMaster=auto"));
	assert.ok(seenArgs[1]!.includes("ControlMaster=no"));
});

test("Fix 3 (negative): double SSH exit 255 stops after ONE retry and reports cloud transport dropped", () => {
	let calls = 0, cleared = 0;
	const out = executeCloudWithRecovery({
		host: "ci@test",
		remoteDir: "/srv/ci/blood-work/warm/demo-slot-1",
		baseExecCmd: "blood test",
		remoteCmd: "tar -xf - && blood test",
		initialSshArgs: ["-o", "ControlMaster=auto"],
		freshSshArgs: sshFreshArgs("/tmp/fake.key"),
		syncSkipped: false,
		inlineTarBuf: Buffer.from("delta"),
		syncMode: "inline-tar(1)",
		execSsh: () => { calls++; return { status: 255, signal: null, stdout: "", stderr: "ssh_exchange_identification" }; },
		mkdirRemote: () => ({ status: 0, signal: null, stdout: "", stderr: "" }),
		fullRsync: () => ({ ok: true, status: 0, ms: 0 }),
		onClearSlot: () => { cleared++; },
	});
	assert.equal(calls, 2);
	assert.equal(cleared, 1);
	assert.equal(out.transportRetried, true);
	assert.equal(out.fatalReason, "cloud transport dropped");
});

test("Fix 3 + Fix 2 composed: SSH 255 -> fresh SSH retry -> slot pruned remotely -> self-heal succeeds", () => {
	let execCalls = 0, rsyncCalls = 0;
	const out = executeCloudWithRecovery({
		host: "ci@test",
		remoteDir: "/srv/ci/blood-work/warm/demo-slot-2",
		baseExecCmd: "blood test",
		remoteCmd: "blood test",
		initialSshArgs: ["-o", "ControlMaster=auto"],
		freshSshArgs: sshFreshArgs("/tmp/fake.key"),
		syncSkipped: true,
		inlineTarBuf: null,
		syncMode: "skip",
		execSsh: (sArgs, cmd) => {
			execCalls++;
			if (execCalls === 1) return { status: 255, signal: null, stdout: "", stderr: "mux dead" };
			assert.ok(sArgs.includes("ControlMaster=no"));
			if (execCalls === 2) return absentSlot(cmd);
			return { status: 0, signal: null, stdout: "healed ok\n", stderr: "" };
		},
		mkdirRemote: (sArgs) => {
			assert.ok(sArgs.includes("ControlMaster=no"));
			return { status: 0, signal: null, stdout: "", stderr: "" };
		},
		fullRsync: () => { rsyncCalls++; return { ok: true, status: 0, ms: 15 }; },
		onClearSlot: () => {},
	});
	assert.equal(out.fatalReason, null);
	assert.equal(out.transportRetried, true);
	assert.equal(out.slotHealed, true);
	assert.equal(execCalls, 3);
	assert.equal(rsyncCalls, 1);
});

// ============================================================================
// Fix 4: Mac selection (`clangReady`, relaxed load/CPU) + backoff retry
// ============================================================================
test("Fix 4: non-clang Mac NEVER shadows clang-ready Mac for `test`, but still eligible for `check`", () => {
	const now = 1_700_000_000_000;
	const candidates = [
		{
			id: "mac-a",
			sock: "/tmp/mac-a.sock",
			state: "/tmp/mac-a.json",
			parsed: { ready: true, available: true, at: now, mode: "turbo", cores: 18, load: 1.0, cpu: 10, activeJobs: 0, maxJobs: 6, clangReady: false },
		},
		{
			id: "mac-b",
			sock: "/tmp/mac-b.sock",
			state: "/tmp/mac-b.json",
			parsed: { ready: true, available: true, at: now, mode: "turbo", cores: 8, load: 8.5, cpu: 82, activeJobs: 1, maxJobs: 4, clangReady: true },
		},
	];
	const pickedTest = selectReadyMac(candidates, "test", now);
	assert.equal(pickedTest?.id, "mac-b");
	assert.equal(pickedTest?.clangReady, true);

	const pickedCheck = selectReadyMac(candidates, "check", now);
	assert.equal(pickedCheck?.id, "mac-a");

	assert.equal(selectReadyMac([{ ...candidates[1]!, parsed: { ...candidates[1]!.parsed, load: 9.5, cpu: 50 } }], "test", now), null);
	assert.equal(selectReadyMac([{ ...candidates[1]!, parsed: { ...candidates[1]!.parsed, load: 2.0, cpu: 89 } }], "test", now), null);
});

test("Fix 4: parseProcLocksStatus & shouldBackoffRetry gating (positive + negative)", () => {
	assert.equal(BACKOFF_RETRY_BUDGET_MS, 45_000);
	const fakeLocks = [
		"1: FLOCK  ADVISORY  WRITE 12345 00:2f:116636972 0 EOF",
		"1: -> FLOCK  ADVISORY  WRITE 12346 00:2f:116636972 0 EOF",
		"1: -> FLOCK  ADVISORY  WRITE 12347 00:2f:116636972 0 EOF",
		"2: FLOCK  ADVISORY  WRITE 99999 08:01:6033694 0 EOF",
	].join("\n");
	assert.deepEqual(parseProcLocksStatus(fakeLocks, 47, 116636972), { active: 1, waiting: 2 });
	assert.deepEqual(parseProcLocksStatus(fakeLocks, 47, 999999), { active: 0, waiting: 0 });
	assert.equal(typeof isLocalGateBusy(), "boolean");

	assert.equal(isTransientCapacityReason("cloud slots full"), true);
	assert.equal(isTransientCapacityReason("repo warm slots full"), true);
	assert.equal(isTransientCapacityReason("no mac available"), true);
	assert.equal(isTransientCapacityReason("mac-a turbo unavailable"), true);
	assert.equal(isTransientCapacityReason("cloud dep/env fallback to local"), false);
	assert.equal(isTransientCapacityReason("workspace too large for mac tar"), false);

	assert.deepEqual(
		shouldBackoffRetry({ macReason: "no mac available", cloudReason: "cloud slots full", hubLoad: 7.2, localGateBusy: false, subcmd: "test", repoKey: "demo" }),
		{ retry: true, allowMac: true, allowCloud: true },
	);
	assert.deepEqual(
		shouldBackoffRetry({ macReason: "mac-a non-zero (verifying on linux)", cloudReason: "cloud slots full", hubLoad: 2.0, localGateBusy: true, subcmd: "test", repoKey: "demo" }),
		{ retry: true, allowMac: false, allowCloud: true },
	);
	assert.equal(
		shouldBackoffRetry({ macReason: "no mac available", cloudReason: "cloud slots full", hubLoad: 3.1, localGateBusy: false, subcmd: "test", repoKey: "demo" }).retry,
		false,
	);
	assert.equal(
		shouldBackoffRetry({ macReason: "mac-a non-zero (verifying on linux)", cloudReason: "cloud dep/env fallback to local", hubLoad: 12.0, localGateBusy: true, subcmd: "test", repoKey: "demo" }).retry,
		false,
	);
});

// ============================================================================
// Fix 5: Verdict cache `--slot` stripping + cross-worktree hash parity
// ============================================================================
test("Fix 5 (positive + negative): normalizedCacheArgs strips --slot while preserving filters & targets", () => {
	assert.deepEqual(normalizedCacheArgs(undefined, ["check", "--slot", "check"], "check"), ["check"]);
	assert.deepEqual(normalizedCacheArgs(undefined, ["check", "--slot=check"], "check"), ["check"]);
	assert.deepEqual(normalizedCacheArgs(undefined, ["test", "--slot", "scaly", "apps/scaly"], "test"), ["test", "apps/scaly"]);
	assert.deepEqual(normalizedCacheArgs(undefined, ["test", "--slot=scaly", "./apps/scaly/"], "test"), ["test", "apps/scaly"]);
	assert.deepEqual(normalizedCacheArgs(undefined, ["test", "--slot", "pkg-core", "packages/auth", "-k", "login"], "test"), ["test", "packages/auth", "-k", "login"]);
	assert.deepEqual(normalizedCacheArgs(undefined, ["check", "--slot"], "check"), ["check"]);
	assert.notDeepEqual(
		normalizedCacheArgs(undefined, ["test", "--slot", "scaly", "apps/scaly", "-k", "foo"], "test"),
		normalizedCacheArgs(undefined, ["test", "--slot", "scaly", "apps/scaly"], "test"),
	);
	assert.notDeepEqual(
		normalizedCacheArgs(undefined, ["test", "--release", "apps/scaly"], "test"),
		normalizedCacheArgs(undefined, ["test", "apps/scaly"], "test"),
	);
});

test("Fix 5: computeContentHashes matches across two separate worktrees with vs without --slot", () => {
	const wt1 = mkdtempSync(join(tmpdir(), "br-wt1-"));
	const wt2 = mkdtempSync(join(tmpdir(), "br-train-wt-"));
	try {
		for (const root of [wt1, wt2]) {
			mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
			mkdirSync(join(root, "apps", "scaly", "src"), { recursive: true });
			mkdirSync(join(root, "apps", "other", "src"), { recursive: true });
			writeFileSync(join(root, "workspace.blood"), 'members = ["packages/core", "apps/scaly", "apps/other"]\n');
			writeFileSync(join(root, "packages", "core", "package.blood"), 'name: "core"\ncaps: []\n');
			writeFileSync(join(root, "packages", "core", "src", "lib.blood"), "pub fn ok() -> i32 { 1 }\n");
			writeFileSync(join(root, "apps", "scaly", "package.blood"), 'name: "scaly"\ncaps: []\n');
			writeFileSync(join(root, "apps", "scaly", "src", "main.blood"), "fn main() {}\n");
			writeFileSync(join(root, "apps", "other", "package.blood"), 'name: "other"\ncaps: []\n');
			writeFileSync(join(root, "apps", "other", "src", "main.blood"), "fn main() {}\n");
		}
		writeFileSync(join(wt2, "apps", "other", "src", "main.blood"), "fn main() { /* edited sibling */ }\n");

		const hAgentTest = computeContentHashes(wt1, undefined, { subcmd: "test", args: ["test", "apps/scaly"], wsRel: "." });
		const hClotTest = computeContentHashes(wt2, undefined, { subcmd: "test", args: ["test", "--slot", "scaly", "./apps/scaly/"], wsRel: "." });
		assert.ok(hAgentTest.contentHash, "contentHash computed");
		assert.equal(hAgentTest.contentHash, hClotTest.contentHash);

		writeFileSync(join(wt2, "apps", "other", "src", "main.blood"), "fn main() {}\n");
		const hAgentCheck = computeContentHashes(wt1, undefined, { subcmd: "check", args: ["check"], wsRel: "." });
		const hClotCheck = computeContentHashes(wt2, undefined, { subcmd: "check", args: ["check", "--slot", "check"], wsRel: "." });
		assert.equal(hAgentCheck.contentHash, hClotCheck.contentHash);

		const hSlottedFullTest = computeContentHashes(wt2, undefined, { subcmd: "test", args: ["test", "--slot", "full"], wsRel: "." });
		assert.equal(hSlottedFullTest.pairedCheckHash, hAgentCheck.contentHash);

		const hFiltered = computeContentHashes(wt2, undefined, { subcmd: "test", args: ["test", "--slot", "scaly", "apps/scaly", "-k", "foo"], wsRel: "." });
		assert.notEqual(hFiltered.contentHash, hAgentTest.contentHash);

		writeFileSync(join(wt2, "apps", "scaly", "src", "main.blood"), "fn main() { let x = 1; }\n");
		const hModified = computeContentHashes(wt2, undefined, { subcmd: "test", args: ["test", "--slot", "scaly", "apps/scaly"], wsRel: "." });
		assert.notEqual(hModified.contentHash, hAgentTest.contentHash);
	} finally {
		rmSync(wt1, { recursive: true, force: true });
		rmSync(wt2, { recursive: true, force: true });
	}
});

// ============================================================================
// Fix 6: BLOOD_NO_VERDICT_CACHE=1 & BLOOD_TEST_* propagation (Cloud + Mac)
// ============================================================================
test("Fix 6: collectForwardedBloodEnv filters opt-out & test env vars safely", () => {
	assert.deepEqual(collectForwardedBloodEnv({}), {});
	assert.deepEqual(collectForwardedBloodEnv({ BLOOD_NO_VERDICT_CACHE: "0", PATH: "/bin", UNRELATED: "1" }), {});
	assert.deepEqual(
		collectForwardedBloodEnv({
			BLOOD_NO_VERDICT_CACHE: "1",
			BLOOD_TEST_VM: "1",
			BLOOD_TEST_CC: "libllvm",
			BLOOD_TEST_COHORT: "0",
			BLOOD_TEST_ALL_REACHING: "1",
			BLOOD_TEST_TIMEOUT_MS: "30000",
			BLOOD_TEST_PROFILE: "1",
			SECRET_KEY: "do-not-forward",
		}),
		{
			BLOOD_NO_VERDICT_CACHE: "1",
			BLOOD_TEST_VM: "1",
			BLOOD_TEST_CC: "libllvm",
			BLOOD_TEST_COHORT: "0",
			BLOOD_TEST_ALL_REACHING: "1",
			BLOOD_TEST_TIMEOUT_MS: "30000",
			BLOOD_TEST_PROFILE: "1",
		},
	);
});

test("Fix 6: Cloud baseExecCmd exports BLOOD_NO_VERDICT_CACHE=1 when set and omits it when unset", () => {
	const cmdSet = buildCloudExecCmd({
		remoteDir: "/srv/ci/blood-work/warm/spine-slot-0",
		wsRel: ".",
		bloodJobs: "4",
		finalArgs: ["test", "packages/cli"],
		env: { BLOOD_NO_VERDICT_CACHE: "1", BLOOD_TEST_VM: "1" },
	});
	assert.ok(cmdSet.includes("BLOOD_NO_VERDICT_CACHE='1'"), `missing BLOOD_NO_VERDICT_CACHE in: ${cmdSet}`);
	assert.ok(cmdSet.includes("BLOOD_TEST_VM='1'"), `missing BLOOD_TEST_VM in: ${cmdSet}`);
	assert.ok(cmdSet.includes("blood 'test' 'packages/cli'"));

	const cmdUnset = buildCloudExecCmd({
		remoteDir: "/srv/ci/blood-work/warm/spine-slot-0",
		wsRel: ".",
		bloodJobs: "4",
		finalArgs: ["test", "packages/cli"],
		env: {},
	});
	assert.ok(!cmdUnset.includes("BLOOD_NO_VERDICT_CACHE"), `unexpected BLOOD_NO_VERDICT_CACHE in: ${cmdUnset}`);
	assert.ok(!cmdUnset.includes("BLOOD_TEST_VM"), `unexpected BLOOD_TEST_VM in: ${cmdUnset}`);
});

test("Fix 6: Mac job payload includes env when BLOOD_NO_VERDICT_CACHE=1 is set and omits env when unset", () => {
	const withFlag = buildMacJobPayload({
		id: "abc123",
		project: "bloodspine",
		subDir: ".",
		args: ["test", "packages/cli"],
		tarGzBase64: "H4sI",
		timeoutMs: 180_000,
		env: { BLOOD_NO_VERDICT_CACHE: "1", BLOOD_TEST_CC: "clang" },
	});
	assert.deepEqual(withFlag.env, { BLOOD_NO_VERDICT_CACHE: "1", BLOOD_TEST_CC: "clang" });

	const withoutFlag = buildMacJobPayload({
		id: "abc124",
		project: "bloodspine",
		subDir: ".",
		args: ["test", "packages/cli"],
		tarGzBase64: "H4sI",
		timeoutMs: 180_000,
		env: {},
	});
	assert.equal("env" in withoutFlag, false, "env key must be omitted when empty for wire compatibility");
});

test("Fix 6: selectReadyMac skips legacy Macs without envForwarding when BLOOD_NO_VERDICT_CACHE=1 is set", () => {
	const now = 1_700_000_000_000;
	const legacyMac = {
		id: "mac-legacy",
		sock: "/tmp/mac-legacy.sock",
		state: "/tmp/mac-legacy.json",
		parsed: { ready: true, available: true, at: now, mode: "turbo", cores: 18, load: 1.0, cpu: 10, activeJobs: 0, maxJobs: 6, clangReady: true },
	};
	const upgradedMac = {
		id: "mac-upgraded",
		sock: "/tmp/mac-upgraded.sock",
		state: "/tmp/mac-upgraded.json",
		parsed: { ready: true, available: true, at: now, mode: "active", cores: 8, load: 1.5, cpu: 20, activeJobs: 0, maxJobs: 4, clangReady: true, envForwarding: true },
	};
	const noCacheEnv = { BLOOD_NO_VERDICT_CACHE: "1" };

	// With BLOOD_NO_VERDICT_CACHE=1: legacy Mac is skipped, upgraded Mac is picked
	assert.equal(selectReadyMac([legacyMac, upgradedMac], "test", now, undefined, noCacheEnv)?.id, "mac-upgraded");
	// If ONLY legacy Mac exists: returns null so Cloud VPS (which exports env over SSH) handles it
	assert.equal(selectReadyMac([legacyMac], "test", now, undefined, noCacheEnv), null);
	// Without env overrides: legacy Mac remains eligible as usual
	assert.equal(selectReadyMac([legacyMac], "test", now, undefined, {})?.id, "mac-legacy");
	// And fleet verdict cache itself is disabled when BLOOD_NO_VERDICT_CACHE=1
	assert.equal(isCacheableCommand(undefined, ["test", "packages/cli"], "test", "/tmp", noCacheEnv), false);
});

// ============================================================================
// Fix 7: Scoped verdict cache fixture inputs (`clot.json` + `.Fs` fallback)
// ============================================================================
test("Fix 7: collapseScopePrefixes deduplicates and absorbs nested prefixes", () => {
	assert.deepEqual(
		collapseScopePrefixes([
			"./packages/registry-parity/src/gen/",
			"packages/registry-parity/",
			"packages/cli/",
			"registry/",
			"registry/components/button.blood",
			"packages/cli",
		]),
		["packages/cli", "packages/registry-parity", "registry"],
	);
});

test("Fix 7 (BloodUI cl-d625 regression): clot.json fixture inputs bust hash on registry/ & registry-parity/src/gen/ mutations", () => {
	const repo = mkdtempSync(join(tmpdir(), "br-bloodui-clot-"));
	try {
		mkdirSync(join(repo, "packages", "core", "src"), { recursive: true });
		mkdirSync(join(repo, "packages", "cli", "src"), { recursive: true });
		mkdirSync(join(repo, "packages", "registry-parity", "src", "gen"), { recursive: true });
		mkdirSync(join(repo, "packages", "other", "src"), { recursive: true });
		mkdirSync(join(repo, "registry", "components"), { recursive: true });
		mkdirSync(join(repo, "scripts"), { recursive: true });

		writeFileSync(
			join(repo, "workspace.blood"),
			'members = ["packages/core", "packages/cli", "packages/registry-parity", "packages/other"]\n',
		);
		writeFileSync(join(repo, "packages", "core", "package.blood"), 'Package {\n  name: "ui.core"\n  caps: []\n  test_caps: []\n}\n');
		writeFileSync(join(repo, "packages", "core", "src", "lib.blood"), "pub fn core() -> i32 { 1 }\n");
		writeFileSync(
			join(repo, "packages", "cli", "package.blood"),
			'Package {\n  name: "ui.cli"\n  caps: [.Fs, .Stdio]\n  test_caps: [.Fs, .Stdio]\n  deps: [Dep { name: "ui.core", caps: [] }]\n}\n',
		);
		writeFileSync(join(repo, "packages", "cli", "src", "main.blood"), "fn main() {}\n");
		writeFileSync(join(repo, "packages", "registry-parity", "package.blood"), 'Package {\n  name: "ui.parity"\n  caps: []\n}\n');
		writeFileSync(join(repo, "packages", "registry-parity", "src", "gen", "out.blood"), "pub fn gen() -> i32 { 1 }\n");
		writeFileSync(join(repo, "packages", "other", "package.blood"), 'Package {\n  name: "ui.other"\n  caps: []\n}\n');
		writeFileSync(join(repo, "packages", "other", "src", "lib.blood"), "pub fn other() -> i32 { 1 }\n");
		writeFileSync(join(repo, "registry", "components", "button.blood"), "pub fn button() -> i32 { 1 }\n");
		writeFileSync(join(repo, "scripts", "embed-registry.sh"), "#!/bin/sh\nexit 0\n");
		writeFileSync(
			join(repo, "clot.json"),
			JSON.stringify({
				version: 1,
				steps: [
					{
						id: "test-cli",
						cmd: "bash scripts/embed-registry.sh --check && blood test packages/cli",
						inputs: [
							"workspace.blood",
							"packages/core/",
							"packages/cli/",
							"registry/",
							"packages/registry-parity/src/gen/",
							"scripts/embed-registry.sh",
						],
					},
				],
			}),
		);

		const prefixes = resolveHashScopePrefixes(repo, ".", ["test", "packages/cli"], "test");
		assert.ok(prefixes !== null, "clot.json covered .Fs test keeps scoped prefixes");
		assert.ok(prefixes.includes("registry"), "includes registry/");
		assert.ok(prefixes.includes("packages/registry-parity/src/gen"), "includes packages/registry-parity/src/gen");
		assert.ok(prefixes.includes("scripts/embed-registry.sh"), "includes single file input");
		assert.ok(!prefixes.includes("packages/other"), "excludes unrelated sibling package");

		const h0 = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.ok(h0.contentHash);

		// 1. Mutate ONLY registry/components/button.blood -> hash MUST change!
		writeFileSync(join(repo, "registry", "components", "button.blood"), "pub fn button() -> i32 { 2 }\n");
		const hReg = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.notEqual(hReg.contentHash, h0.contentHash, "mutating registry/components/button.blood MUST bust verdict hash");

		// 2. Mutate ONLY packages/registry-parity/src/gen/out.blood -> hash MUST change!
		writeFileSync(join(repo, "packages", "registry-parity", "src", "gen", "out.blood"), "pub fn gen() -> i32 { 2 }\n");
		const hGen = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.notEqual(hGen.contentHash, hReg.contentHash, "mutating packages/registry-parity/src/gen/out.blood MUST bust verdict hash");

		// 3. Mutate ONLY single-file input scripts/embed-registry.sh -> hash MUST change!
		writeFileSync(join(repo, "scripts", "embed-registry.sh"), "#!/bin/sh\necho changed\n");
		const hScript = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.notEqual(hScript.contentHash, hGen.contentHash, "mutating file-level clot.json input MUST bust verdict hash");

		// 4. Mutate ONLY unrelated packages/other/src/lib.blood -> hash MUST stay cached!
		writeFileSync(join(repo, "packages", "other", "src", "lib.blood"), "pub fn other() -> i32 { 999 }\n");
		const hOther = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.equal(hOther.contentHash, hScript.contentHash, "unrelated sibling edit must preserve scoped cache hit");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("Fix 7 (conservative .Fs fallback): .Fs test WITHOUT clot.json uses full workspace key so external fixtures bust hash", () => {
	const repo = mkdtempSync(join(tmpdir(), "br-bloodui-fs-"));
	try {
		mkdirSync(join(repo, "packages", "cli", "src"), { recursive: true });
		mkdirSync(join(repo, "packages", "registry-parity", "src", "gen"), { recursive: true });
		mkdirSync(join(repo, "registry", "components"), { recursive: true });

		writeFileSync(join(repo, "workspace.blood"), 'members = ["packages/cli", "packages/registry-parity"]\n');
		writeFileSync(join(repo, "packages", "cli", "package.blood"), 'Package {\n  name: "ui.cli"\n  test_caps: [.Fs]\n}\n');
		writeFileSync(join(repo, "packages", "cli", "src", "main.blood"), "fn main() {}\n");
		writeFileSync(join(repo, "packages", "registry-parity", "package.blood"), 'Package {\n  name: "ui.parity"\n  caps: []\n}\n');
		writeFileSync(join(repo, "packages", "registry-parity", "src", "gen", "out.blood"), "pub fn gen() -> i32 { 1 }\n");
		writeFileSync(join(repo, "registry", "components", "button.blood"), "pub fn button() -> i32 { 1 }\n");

		assert.equal(
			resolveHashScopePrefixes(repo, ".", ["test", "packages/cli"], "test"),
			null,
			".Fs test without clot.json step inputs MUST fall back to full workspace hash",
		);
		const h0 = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.ok(h0.contentHash);

		writeFileSync(join(repo, "registry", "components", "button.blood"), "pub fn button() -> i32 { 2 }\n");
		const h1 = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.notEqual(h1.contentHash, h0.contentHash, "registry mutation MUST bust hash without clot.json");

		writeFileSync(join(repo, "packages", "registry-parity", "src", "gen", "out.blood"), "pub fn gen() -> i32 { 2 }\n");
		const h2 = computeContentHashes(repo, undefined, { subcmd: "test", args: ["test", "packages/cli"], wsRel: "." });
		assert.notEqual(h2.contentHash, h1.contentHash, "registry-parity/src/gen mutation MUST bust hash without clot.json");

		// Pure package (caps: []) in the same repo STILL gets fast scoped hashing
		assert.deepEqual(
			resolveHashScopePrefixes(repo, ".", ["test", "packages/registry-parity"], "test"),
			["packages/registry-parity"],
		);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});

test("Parameterization: fleet.json & state-dir discovery work with zero hardcoded hosts", () => {
	const dir = mkdtempSync(join(tmpdir(), "br-cfg-"));
	try {
		const cfgDir = join(dir, "cfg");
		const stDir = join(dir, "state");
		mkdirSync(cfgDir, { recursive: true });
		mkdirSync(stDir, { recursive: true });
		writeFileSync(
			join(cfgDir, "fleet.json"),
			JSON.stringify({
				version: 1,
				nodes: [
					{ id: "cloud-vps", host: "runner@192.0.2.10", ssh_key: "/tmp/test.key" },
					{ id: "mac-studio", transport: "blood-bridge-v1", arch: "arm64-darwin" },
				],
			}),
		);
		writeFileSync(join(stDir, "mac-spare.sock"), "");
		writeFileSync(join(stDir, "mac-spare.state.json"), "{}");

		const cloud = getCloudConfig(cfgDir, {});
		assert.equal(cloud.host, "runner@192.0.2.10");
		assert.equal(cloud.key, "/tmp/test.key");

		const macs = discoverMacNodes(cfgDir, stDir, {});
		assert.deepEqual(macs.map((m) => m.id), ["mac-spare", "mac-studio"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

console.log(`\nALL ${passed} SELF-TESTS PASSED.`);
