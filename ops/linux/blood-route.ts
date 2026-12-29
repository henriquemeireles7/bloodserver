#!/usr/bin/env bun
/**
 * Fleet-wide Blood load balancer v7.1 (MIT parameterized):
 *   - Two-phase lazy snapshot + scoped verdict cache with `clot.json` fixture inputs & `.Fs` fallback.
 *   - `--slot` normalization + paired workspace-wide `test -> check` verdict seeding.
 *   - Full `BLOOD_NO_VERDICT_CACHE=1` and `BLOOD_TEST_*` env propagation to Cloud VPS and upgraded Mac workers.
 *   - Mac tar hygiene (24 MB ceiling, 32 MB buffer, 180s test timeout) & `clangReady` Mac filter.
 *   - Cloud VPS self-healing (fresh non-multiplexed SSH retry on exit 255 + ONCE slot-pruned self-heal).
 *   - 45s transient-capacity remote backoff retry under local hub load or `local-gate.sh` contention.
 *
 * Off switches:
 *   BLOOD_LOCAL=1                   -> run locally for one command
 *   BLOOD_NO_VERDICT_CACHE=1        -> bypass fleet verdict & build artifact cache (and forward to workers)
 *   BLOOD_NO_BACKOFF_RETRY=1        -> disable 45s transient-capacity remote backoff retry
 *   touch ~/.config/bloodserver/OFF -> disable offload globally
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import {
	AUTO_CLEAN_BIN,
	collectForwardedBloodEnv,
	createRouterContext,
	ensureStateDirs,
	HEAVY_TEST_REPOS,
	LOCAL_GATE_BIN,
	logRun,
	PRUNE_STAMP,
	REAL_BLOOD,
	type RouterContext,
} from "./blood-route-common.ts";
import { tryCloud } from "./blood-route-cloud.ts";
import {
	backoffRetryRemote,
	isLocalGateBusy,
	pickReadyMac,
	shouldBackoffRetry,
	tryMac,
} from "./blood-route-mac.ts";
import {
	canOffload,
	tryBuildArtifactCacheHit,
	tryVerdictCacheHit,
} from "./blood-route-cache.ts";
import { computeContentHashes } from "./blood-route-scope.ts";

export {
	BACKOFF_RETRY_BUDGET_MS,
	collectForwardedBloodEnv,
	discoverMacNodes,
	getCloudConfig,
	MAC_TAR_MAX_BUFFER,
	MAC_TAR_MAX_BYTES,
	MAC_TEST_TAR_EXCLUDES,
	MAC_TEST_TIMEOUT_MS,
	type CloudExecResult,
	type CloudRecoveryOutcome,
	type MacNodeCandidate,
} from "./blood-route-common.ts";
export {
	buildCloudExecCmd,
	executeCloudWithRecovery,
	sshBaseArgs,
	sshFreshArgs,
	warmSlotOrder,
	acquireSlotWithWait,
} from "./blood-route-cloud.ts";
export {
	backoffRetryRemote,
	buildMacJobPayload,
	buildMacTestTarArgs,
	finalCloudWaitMs,
	hasQueuedCandidate,
	isLocalGateBusy,
	isTransientCapacityReason,
	parseProcLocksStatus,
	selectReadyMac,
	shouldBackoffRetry,
} from "./blood-route-mac.ts";
export {
	collapseScopePrefixes,
	computeContentHashes,
	isCacheableCommand,
	normalizedCacheArgs,
	resolveHashScopePrefixes,
} from "./blood-route-scope.ts";

function maybeBackgroundPrune() {
	try {
		if (!existsSync(AUTO_CLEAN_BIN)) return;
		const now = Date.now();
		if (existsSync(PRUNE_STAMP)) {
			const prev = Number(readFileSync(PRUNE_STAMP, "utf8").trim()) || 0;
			if (now - prev < 30 * 60_000) return;
		}
		writeFileSync(PRUNE_STAMP, `${now}\n`, { mode: 0o600 });
		const child = spawn("/usr/bin/nice", ["-n", "19", "/bin/sh", AUTO_CLEAN_BIN], {
			cwd: "/",
			detached: true,
			stdio: "ignore",
		});
		child.unref();
	} catch {}
}

function runLocal(ctx: RouterContext, reason: string): number {
	const useGate = existsSync(LOCAL_GATE_BIN);
	const res = useGate
		? spawnSync(LOCAL_GATE_BIN, ["blood", "1", REAL_BLOOD, ...ctx.args], {
				cwd: ctx.cwd,
				stdio: "inherit",
				env: { ...process.env, BLOOD_JOBS: "1" },
			})
		: spawnSync(REAL_BLOOD, ctx.args, {
				cwd: ctx.cwd,
				stdio: "inherit",
				env: { ...process.env, BLOOD_JOBS: "1" },
			});
	const code = res.status ?? 1;
	logRun(ctx, "openbot-main", code, reason);
	return code;
}

async function main() {
	ensureStateDirs();
	const ctx = createRouterContext();
	const check = canOffload(ctx);
	if (!check.ok) {
		process.exit(runLocal(ctx, check.reason));
	}

	const { contentHash, pairedCheckHash } = computeContentHashes(ctx.ws.root, check.buildPlan, { ctx });

	if (tryVerdictCacheHit(ctx, contentHash)) {
		process.exit(0);
	}
	if (tryBuildArtifactCacheHit(ctx, contentHash, check.buildPlan)) {
		process.exit(0);
	}

	const force = process.env.BLOOD_NODE || "";
	if (force === "mac") {
		const m = await tryMac(ctx, contentHash, pairedCheckHash);
		if (m.handled) process.exit(m.exit);
		process.exit(runLocal(ctx, `forced-mac-fallback:${m.reason}`));
	}
	if (force === "cloud") {
		const c = await tryCloud(ctx, contentHash, pairedCheckHash, check.buildPlan, maybeBackgroundPrune);
		if (c.handled) process.exit(c.exit);
		process.exit(runLocal(ctx, `forced-cloud-fallback:${c.reason}`));
	}

	let macReason: string | null = null;
	let cloudReason: string | null = null;
	let fallbackOrder = "";

	const forwardedEnv = collectForwardedBloodEnv(process.env);
	const readyMac = pickReadyMac(ctx.subcmd, undefined, forwardedEnv);
	const macEligible =
		readyMac &&
		(ctx.subcmd === "check" || (ctx.subcmd === "test" && readyMac.clangReady && !HEAVY_TEST_REPOS.has(ctx.repoKey)));
	if (macEligible) {
		const m = await tryMac(ctx, contentHash, pairedCheckHash);
		if (m.handled) process.exit(m.exit);
		macReason = m.reason;
		const c = await tryCloud(ctx, contentHash, pairedCheckHash, check.buildPlan, maybeBackgroundPrune);
		if (c.handled) process.exit(c.exit);
		cloudReason = c.reason;
		fallbackOrder = `${m.reason};${c.reason}`;
	} else {
		const c = await tryCloud(ctx, contentHash, pairedCheckHash, check.buildPlan, maybeBackgroundPrune);
		if (c.handled) process.exit(c.exit);
		cloudReason = c.reason;
		fallbackOrder = c.reason;

		if (ctx.subcmd === "check" || ctx.subcmd === "test") {
			const m = await tryMac(ctx, contentHash, pairedCheckHash);
			if (m.handled) process.exit(m.exit);
			macReason = m.reason;
			fallbackOrder = `${c.reason};${m.reason}`;
		}
	}

	const hubLoad = loadavg()[0] || 0;
	const retryPlan = shouldBackoffRetry({
		macReason,
		cloudReason,
		hubLoad,
		localGateBusy: hubLoad >= 6.0 ? false : isLocalGateBusy(),
		subcmd: ctx.subcmd,
		repoKey: ctx.repoKey,
		disabled: process.env.BLOOD_NO_BACKOFF_RETRY === "1",
	});
	if (retryPlan.retry) {
		const retried = await backoffRetryRemote(
			ctx,
			contentHash,
			pairedCheckHash,
			check.buildPlan,
			retryPlan,
			maybeBackgroundPrune,
		);
		if (retried.handled) process.exit(retried.exit);
		process.exit(runLocal(ctx, `fallback-after-backoff:${fallbackOrder};${retried.reason}`));
	}

	process.exit(runLocal(ctx, `fallback:${fallbackOrder}`));
}

if (import.meta.main) {
	void main();
}
