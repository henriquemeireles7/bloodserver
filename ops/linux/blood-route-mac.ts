/**
 * Mac bridge worker selection, tar/payload construction (with explicit env propagation),
 * local-gate contention detection, and transient-capacity backoff retry for blood-route.ts.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
	BACKOFF_RETRY_BUDGET_MS,
	BUILD_CACHE_DIR,
	type BuildPlan,
	CLOUD_SLOTS,
	collectForwardedBloodEnv,
	discoverMacNodes,
	HEAVY_TEST_REPOS,
	logRun,
	MAC_TAR_MAX_BUFFER,
	MAC_TAR_MAX_BYTES,
	MAC_TEST_TAR_EXCLUDES,
	MAC_TEST_TIMEOUT_MS,
	type MacNodeCandidate,
	type RouterContext,
	VERDICT_DIR,
} from "./blood-route-common.ts";
import {
	countActiveSlots,
	isClearBloodCompileOrTestError,
	isMissingHostToolchainError,
	isMissingPkgCacheError,
	tryCloud,
} from "./blood-route-cloud.ts";
import {
	canOffload,
	saveVerdictCache,
	tryBuildArtifactCacheHit,
	tryVerdictCacheHit,
} from "./blood-route-cache.ts";
import { computeContentHashes } from "./blood-route-scope.ts";

export function parseProcLocksStatus(locksText: string, dev: number, ino: number): { active: number; waiting: number } {
	const d = BigInt(dev);
	const major = Number(((d >> 8n) & 0xfffn) | ((d >> 32n) & ~0xfffn));
	const minor = Number((d & 0xffn) | ((d >> 12n) & ~0xffn));
	const key = `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}:${ino}`;
	if (!locksText.includes(key)) return { active: 0, waiting: 0 };
	let active = 0;
	let waiting = 0;
	let pos = 0;
	while (true) {
		const idx = locksText.indexOf(key, pos);
		if (idx === -1) break;
		const lineStart = locksText.lastIndexOf("\n", idx) + 1;
		const lineEnd = locksText.indexOf("\n", idx);
		const line = locksText.slice(lineStart, lineEnd === -1 ? locksText.length : lineEnd).trim();
		const cols = line.split(/\s+/);
		if (cols[1] === "FLOCK" && cols[5] === key) active++;
		else if (cols[1] === "->" && cols[2] === "FLOCK" && cols[6] === key) waiting++;
		pos = lineEnd === -1 ? locksText.length : lineEnd + 1;
	}
	return { active, waiting };
}

export function isLocalGateBusy(lockPath = "/tmp/bloodserver-gate-blood-0.lock", requireWaiter = false): boolean {
	try {
		if (!existsSync(lockPath)) return false;
		const st = statSync(lockPath);
		const locksText = readFileSync("/proc/locks", "utf8");
		const { active, waiting } = parseProcLocksStatus(locksText, st.dev, st.ino);
		return requireWaiter ? active > 0 && waiting > 0 : active > 0 || waiting > 0;
	} catch {
		return false;
	}
}

export function selectReadyMac(
	candidates: MacNodeCandidate[],
	forSubcmd: string = process.argv[2] || "",
	nowMs: number = Date.now(),
	excludeIds?: Set<string>,
	forwardedEnv?: Record<string, string>,
): { id: string; sock: string; state: string; mode: string; clangReady: boolean } | null {
	const needsEnvForwarding = Boolean(forwardedEnv && Object.keys(forwardedEnv).length > 0);
	let best: { id: string; sock: string; state: string; mode: string; clangReady: boolean; score: number } | null = null;
	for (const node of candidates) {
		if (excludeIds?.has(node.id)) continue;
		const s = node.parsed;
		if (!s.ready || s.available === false) continue;
		if (nowMs - (Number(s.at) || 0) > 30_000) continue;
		if (typeof s.activeJobs === "number" && typeof s.maxJobs === "number" && s.activeJobs >= s.maxJobs) continue;
		if (typeof s.battery === "number" && s.battery > 0 && s.battery < 22) continue;
		// When explicit env overrides (e.g. BLOOD_NO_VERDICT_CACHE=1) are set, never route to a
		// legacy Mac worker that does not advertise `envForwarding: true` in its heartbeat.
		if (needsEnvForwarding && !Boolean(s.envForwarding)) continue;
		const clangReady = Boolean(s.clangReady);
		if (forSubcmd === "test" && !clangReady) continue;
		const cores = Number(s.cores) || 8;
		const load = Number(s.load) || 0;
		const cpu = Number(s.cpu) || 0;
		if (forSubcmd === "test" && (load > cores * 1.15 || cpu > 88)) continue;
		const mode = String(s.mode || "active");
		const score =
			(mode === "turbo" ? 100 : 25) +
			(cores >= 16 ? 35 : 0) +
			(forSubcmd === "test" && clangReady ? 30 : 0) -
			(Number(s.activeJobs) || 0) * 12 -
			load * 2;
		if (!best || score > best.score) {
			best = { id: node.id, sock: node.sock, state: node.state, mode, clangReady, score };
		}
	}
	return best;
}

export function pickReadyMac(
	forSubcmd: string,
	excludeIds?: Set<string>,
	forwardedEnv?: Record<string, string>,
): { id: string; sock: string; state: string; mode: string; clangReady: boolean } | null {
	const nodes = discoverMacNodes();
	const candidates: MacNodeCandidate[] = [];
	for (const node of nodes) {
		if (excludeIds?.has(node.id)) continue;
		if (!existsSync(node.sock) || !existsSync(node.state)) continue;
		try {
			const parsed = JSON.parse(readFileSync(node.state, "utf8"));
			if (parsed && typeof parsed === "object") {
				candidates.push({ ...node, parsed: parsed as Record<string, unknown> });
			}
		} catch {}
	}
	return selectReadyMac(candidates, forSubcmd, Date.now(), excludeIds, forwardedEnv);
}

export function buildMacTestTarArgs(): string[] {
	return ["-czf", "-", ...MAC_TEST_TAR_EXCLUDES.map((pat) => `--exclude=${pat}`), "."];
}

/**
 * Builds the JSON job frame sent over a Mac bridge Unix socket, including `env` when
 * explicit Blood opt-out/test flags (e.g. `BLOOD_NO_VERDICT_CACHE=1`) are set.
 */
export function buildMacJobPayload(params: {
	id: string;
	project: string;
	subDir: string;
	args: string[];
	tarGzBase64: string;
	timeoutMs: number;
	env?: Record<string, string | undefined>;
}): Record<string, unknown> {
	const forwarded = collectForwardedBloodEnv(params.env);
	const payload: Record<string, unknown> = {
		kind: "job",
		id: params.id,
		project: params.project,
		subDir: params.subDir,
		args: params.args,
		tarGzBase64: params.tarGzBase64,
		timeoutMs: params.timeoutMs,
	};
	if (Object.keys(forwarded).length > 0) {
		payload.env = forwarded;
	}
	return payload;
}

export async function tryMac(
	ctx: RouterContext,
	contentHash: string | null,
	pairedCheckHash: string | null,
): Promise<{ handled: boolean; exit: number; reason: string }> {
	if (ctx.subcmd !== "check" && ctx.subcmd !== "test") return { handled: false, exit: 255, reason: "mac check/test only" };
	if (!canOffload(ctx).ok) return { handled: false, exit: 255, reason: "offload disabled while queued" };
	const forwardedEnv = collectForwardedBloodEnv(process.env);
	const firstMac = pickReadyMac(ctx.subcmd, undefined, forwardedEnv);
	if (!firstMac) {
		return {
			handled: false,
			exit: 255,
			reason: Object.keys(forwardedEnv).length > 0 ? "no mac with envForwarding available" : "no mac available",
		};
	}
	if (performance.now() - ctx.startMs > 1000) {
		({ contentHash, pairedCheckHash } = computeContentHashes(ctx.ws.root, undefined, { ctx }));
	}
	const tar =
		ctx.subcmd === "check"
			? spawnSync(
					"/bin/sh",
					[
						"-c",
						"find . \\( -name '.git' -o -name '.blood' -o -name 'build' -o -name 'target' -o -name 'node_modules' -o -name '.cache' -o -name 'dist' \\) -prune -o -type f \\( -name '*.blood' -o -name 'package.lock' -o -name 'blood-toolchain.toml' \\) -print0 | tar -czf - --null -T -",
					],
					{ cwd: ctx.ws.root, maxBuffer: MAC_TAR_MAX_BUFFER, timeout: 15_000, env: { ...process.env, GZIP: "-1" } },
				)
			: spawnSync("tar", buildMacTestTarArgs(), {
					cwd: ctx.ws.root,
					maxBuffer: MAC_TAR_MAX_BUFFER,
					timeout: 15_000,
					env: { ...process.env, GZIP: "-1" },
				});
	if (tar.status !== 0 || !tar.stdout || tar.stdout.length > MAC_TAR_MAX_BYTES) {
		return { handled: false, exit: 255, reason: "workspace too large for mac tar" };
	}

	const timeoutMs = ctx.subcmd === "check" ? 45_000 : MAC_TEST_TIMEOUT_MS;
	const tarGzBase64 = tar.stdout.toString("base64");
	const macCount = Math.max(discoverMacNodes().length, 1);
	const triedMacs = new Set<string>();
	let macNode: { id: string; sock: string; state: string; mode: string; clangReady: boolean } | null = firstMac;
	let lastResult: { handled: boolean; exit: number; reason: string } = {
		handled: false,
		exit: 255,
		reason: "no mac available",
	};

	while (macNode && triedMacs.size < macCount) {
		triedMacs.add(macNode.id);
		const id = randomBytes(12).toString("hex");
		const payload =
			JSON.stringify(
				buildMacJobPayload({
					id,
					project: ctx.repoKey,
					subDir: ctx.ws.rel,
					args: ctx.args,
					tarGzBase64,
					timeoutMs,
					env: process.env,
				}),
			) + "\n";

		const res = await new Promise<{ handled: boolean; exit: number; reason: string; tryNextMac?: boolean }>(
			(resolveDone) => {
				const sock = createConnection(macNode!.sock);
				let buf = "";
				let settled = false;
				const done = (r: { handled: boolean; exit: number; reason: string; tryNextMac?: boolean }) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					try { sock.destroy(); } catch {}
					resolveDone(r);
				};
				const timer = setTimeout(() => done({ handled: false, exit: 255, reason: "mac timeout" }), timeoutMs + 5000);
				sock.on("error", () => done({ handled: false, exit: 255, reason: "mac socket error", tryNextMac: true }));
				sock.on("connect", () => sock.write(payload));
				sock.setEncoding("utf8");
				sock.on("data", (chunk: string) => {
					buf += chunk;
					const nl = buf.indexOf("\n");
					if (nl === -1) return;
					const line = buf.slice(0, nl).trim();
					try {
						const msg = JSON.parse(line);
						if (msg.status === "unavailable") {
							done({ handled: false, exit: 255, reason: msg.stderr || "mac busy", tryNextMac: true });
							return;
						}
						if (msg.exit === 0) {
							saveVerdictCache(ctx.subcmd, contentHash, msg.stdout || "", msg.stderr || "");
							if (pairedCheckHash) saveVerdictCache("check", pairedCheckHash, "ok: check\n", "");
							if (msg.stdout) process.stdout.write(msg.stdout);
							if (msg.stderr) process.stderr.write(msg.stderr);
							logRun(ctx, macNode!.id, 0, `${macNode!.id} warm-${ctx.repoKey}`);
							done({ handled: true, exit: 0, reason: `${macNode!.id} pass` });
						} else {
							const combined = `${msg.stdout || ""}\n${msg.stderr || ""}`;
							if (
								isClearBloodCompileOrTestError(combined) &&
								!isMissingPkgCacheError(combined) &&
								!isMissingHostToolchainError(combined)
							) {
								if (msg.stdout) process.stdout.write(msg.stdout);
								if (msg.stderr) process.stderr.write(msg.stderr);
								logRun(ctx, macNode!.id, msg.exit ?? 1, `${macNode!.id} blood-error`);
								done({ handled: true, exit: msg.exit ?? 1, reason: `${macNode!.id} blood error` });
							} else {
								done({ handled: false, exit: msg.exit ?? 1, reason: `${macNode!.id} non-zero (verifying on linux)` });
							}
						}
					} catch {
						done({ handled: false, exit: 255, reason: "bad mac reply" });
					}
				});
				sock.on("end", () => done({ handled: false, exit: 255, reason: "mac closed early", tryNextMac: true }));
			},
		);

		if (res.handled) return { handled: true, exit: res.exit, reason: res.reason };
		lastResult = { handled: false, exit: res.exit, reason: res.reason };
		if (!res.tryNextMac) break;
		macNode = pickReadyMac(ctx.subcmd, triedMacs, forwardedEnv);
	}
	return lastResult;
}

export function isTransientCapacityReason(reason: string | null | undefined): boolean {
	if (!reason) return false;
	const r = reason.toLowerCase();
	return (
		r.includes("cloud slots full") ||
		r.includes("repo warm slots full") ||
		r.includes("no mac available") ||
		r.includes("slots full") ||
		r.includes("mac busy") ||
		r.includes("unavailable")
	);
}

export function shouldBackoffRetry(params: {
	macReason: string | null;
	cloudReason: string | null;
	hubLoad: number;
	localGateBusy: boolean;
	subcmd: string;
	repoKey: string;
	disabled?: boolean;
}): { retry: boolean; allowMac: boolean; allowCloud: boolean } {
	if (params.disabled) return { retry: false, allowMac: false, allowCloud: false };
	const hubUnderPressure = params.hubLoad >= 6.0 || params.localGateBusy;
	if (!hubUnderPressure) return { retry: false, allowMac: false, allowCloud: false };

	const cloudTransient = isTransientCapacityReason(params.cloudReason);
	const macTransient = isTransientCapacityReason(params.macReason);
	const macEligibleForSubcmd =
		params.subcmd === "check" || (params.subcmd === "test" && !HEAVY_TEST_REPOS.has(params.repoKey));
	const macHardFail = Boolean(
		params.macReason &&
			(params.macReason.includes("non-zero") ||
				params.macReason.includes("too large") ||
				params.macReason.includes("timeout")),
	);
	const allowMac = macEligibleForSubcmd && !macHardFail;
	const allowCloud = cloudTransient;
	const retry = cloudTransient || (allowMac && macTransient);
	return { retry, allowMac, allowCloud };
}

export function finalCloudWaitMs(startMs: number): number {
	if (process.env.BLOOD_LONG_WAIT === "0" || !isLocalGateBusy(undefined, true)) return 5_000;
	return Math.max(5_000, Math.min(60_000, 165_000 - (performance.now() - startMs)));
}

export function hasQueuedCandidate(subcmd: string, key: string | null): boolean {
	if (!key) return false;
	if (subcmd === "build") return existsSync(join(BUILD_CACHE_DIR, key + ".json"));
	return existsSync(join(VERDICT_DIR, subcmd + "-" + key + ".json"));
}

export async function backoffRetryRemote(
	ctx: RouterContext,
	contentHash: string | null,
	pairedCheckHash: string | null,
	buildPlan: BuildPlan | undefined,
	plan: { allowMac: boolean; allowCloud: boolean },
	onPrune: () => void,
	budgetMs: number = BACKOFF_RETRY_BUDGET_MS,
): Promise<{ handled: boolean; exit: number; reason: string }> {
	const candidate = contentHash;
	const deadline = performance.now() + budgetMs;
	const forwardedEnv = collectForwardedBloodEnv(process.env);
	let allowMac = plan.allowMac;
	let allowCloud = plan.allowCloud;
	let delayMs = 1500;
	let lastReason = "backoff-exhausted";
	let retriedCloud = false;

	while (performance.now() < deadline && (allowMac || allowCloud)) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) break;
		await Bun.sleep(Math.min(remaining, delayMs + Math.random() * 500));
		delayMs = Math.min(4000, Math.round(delayMs * 1.5));

		const current = canOffload(ctx);
		if (!current.ok) return { handled: false, exit: 255, reason: "offload disabled during backoff" };
		buildPlan = current.buildPlan;
		if (hasQueuedCandidate(ctx.subcmd, candidate)) {
			({ contentHash, pairedCheckHash } = computeContentHashes(ctx.ws.root, buildPlan, { ctx }));
		} else {
			contentHash = pairedCheckHash = null;
		}

		if (tryVerdictCacheHit(ctx, contentHash)) return { handled: true, exit: 0, reason: "backoff-verdict-cache-hit" };
		if (tryBuildArtifactCacheHit(ctx, contentHash, buildPlan)) {
			return { handled: true, exit: 0, reason: "backoff-build-cache-hit" };
		}

		if (allowMac && pickReadyMac(ctx.subcmd, undefined, forwardedEnv)) {
			const m = await tryMac(ctx, contentHash, pairedCheckHash);
			if (m.handled) return m;
			lastReason = `retry-mac:${m.reason}`;
			if (!isTransientCapacityReason(m.reason)) allowMac = false;
		}

		const leftForCloud = Math.round(deadline - performance.now());
		if (allowCloud && leftForCloud >= 2000 && countActiveSlots("bloodserver-cloud-slot", CLOUD_SLOTS) < CLOUD_SLOTS) {
			retriedCloud = true;
			const c = await tryCloud(ctx, contentHash, pairedCheckHash, buildPlan, onPrune, Math.min(leftForCloud, 15_000));
			if (c.handled) return c;
			lastReason = `retry-cloud:${c.reason}`;
			if (!isTransientCapacityReason(c.reason)) allowCloud = false;
		}
	}

	const finalPlan = allowCloud && !retriedCloud ? canOffload(ctx) : null;
	if (finalPlan?.ok) {
		const c = await tryCloud(ctx, null, null, finalPlan.buildPlan, onPrune, finalCloudWaitMs(ctx.startMs));
		if (c.handled) return c;
		lastReason = `retry-cloud:${c.reason}`;
	}

	return { handled: false, exit: 255, reason: lastReason };
}
