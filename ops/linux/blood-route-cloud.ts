/**
 * Cloud VPS SSH/rsync execution, warm slot management, environment forwarding,
 * fresh-SSH exit-255 retry, and slot-pruned self-healing for blood-route.ts.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import {
	type BuildPlan,
	CLOUD_PKGS_REMOTE_DIR,
	CLOUD_REMOTE_PATH_PREFIX,
	CLOUD_SLOTS,
	type CloudExecResult,
	type CloudRecoveryOutcome,
	collectForwardedBloodEnv,
	CONFIG_DIR,
	getCloudConfig,
	HEAVY_SHARD_REPOS,
	logRun,
	MANIFEST_DIR,
	PKGS_DIR,
	PKGS_STAMP,
	REPO_WARM_SLOTS,
	type RouterContext,
	shellSingleQuote,
	SSH_CM_DIR,
	STATE_DIR,
} from "./blood-route-common.ts";
import {
	canOffload,
	computeSyncSnapshot,
	formatBuildOutput,
	saveBuildArtifactCache,
	saveVerdictCache,
} from "./blood-route-cache.ts";
import { computeContentHashes } from "./blood-route-scope.ts";
import {
	acquireSlotWithWait,
	clearSlotState,
	computeDeltaFiles,
	countActiveSlots,
	findMatchingFpSlot,
	getStickyRepoSlot,
	loadSlotManifest,
	releaseSlot,
	saveSlotManifest,
	saveStickyRepoSlot,
	warmSlotOrder,
} from "./blood-route-slots.ts";

export { acquireSlotWithWait, countActiveSlots, warmSlotOrder };

export function sshBaseArgs(poolIdx = 0, cloudKey: string = getCloudConfig().key): string[] {
	const pool = ((poolIdx % 4) + 4) % 4;
	return [
		"-i", cloudKey,
		"-o", "IdentitiesOnly=yes",
		"-o", "BatchMode=yes",
		"-o", "StrictHostKeyChecking=yes",
		"-o", "ConnectTimeout=5",
		"-o", "ServerAliveInterval=15",
		"-o", "ServerAliveCountMax=3",
		"-o", "ControlMaster=auto",
		"-o", `ControlPath=${SSH_CM_DIR}/blood-p${pool}-%C`,
		"-o", "ControlPersist=600",
	];
}

export function sshFreshArgs(cloudKey: string = getCloudConfig().key): string[] {
	return [
		"-i", cloudKey,
		"-o", "IdentitiesOnly=yes",
		"-o", "BatchMode=yes",
		"-o", "StrictHostKeyChecking=yes",
		"-o", "ConnectTimeout=5",
		"-o", "ServerAliveInterval=15",
		"-o", "ServerAliveCountMax=3",
		"-o", "ControlMaster=no",
		"-o", "ControlPath=none",
	];
}

function computePkgsSignature(): string {
	try {
		if (!existsSync(PKGS_DIR)) return "";
		const names = readdirSync(PKGS_DIR).sort();
		const st = statSync(PKGS_DIR);
		return `${names.length}:${Math.floor(st.mtimeMs)}:${names.slice(-5).join(",")}`;
	} catch {
		return "";
	}
}

function ensureCloudPkgsSynced(host: string, sshStr: string, force = false): boolean {
	try {
		if (!existsSync(PKGS_DIR)) return false;
		const sig = computePkgsSignature();
		if (!force && sig && existsSync(PKGS_STAMP)) {
			const prev = readFileSync(PKGS_STAMP, "utf8").trim();
			const stampAge = Date.now() - statSync(PKGS_STAMP).mtimeMs;
			if (prev === sig && stampAge < 30 * 60_000) return true;
		}
		const r = spawnSync(
			"rsync",
			["-az", "--chmod=go-w", "--compress-level=1", "-e", sshStr, `${PKGS_DIR}/`, `${host}:${CLOUD_PKGS_REMOTE_DIR}/`],
			{ cwd: "/", encoding: "utf8", timeout: 45_000 },
		);
		if (r.status === 0 && sig) {
			writeFileSync(PKGS_STAMP, `${sig}\n`, { mode: 0o600 });
			return true;
		}
		return r.status === 0;
	} catch {
		return false;
	}
}

export function isMissingPkgCacheError(text: string): boolean {
	return (
		text.includes("missing or invalid package provenance receipt") ||
		text.includes("cannot read safe package tree") ||
		text.includes("run blood pkg fetch") ||
		text.includes("could not fetch")
	);
}

export function isMissingHostToolchainError(text: string): boolean {
	if (text.includes("whisper-ctranslate2") || text.includes("whisper model") || text.includes("binary not found")) {
		return true;
	}
	const mentionsMedia =
		text.includes("ffmpeg") || text.includes("ffprobe") || text.includes("playwright") || text.includes("chromium");
	return mentionsMedia && (text.includes("not found") || text.includes("No such file") || text.includes("spawn failed"));
}

export function isClearBloodCompileOrTestError(text: string): boolean {
	return (
		text.includes("error: [parse]") ||
		text.includes("error: [type]") ||
		text.includes("error: [resolve]") ||
		text.includes("error: [lower]") ||
		text.includes("definition(s) refused") ||
		text.includes("hint: add `needs {")
	);
}

/**
 * Builds the remote Cloud VPS shell command, exporting `BLOOD_JOBS` and every explicit
 * Blood opt-out/test flag (including `BLOOD_NO_VERDICT_CACHE=1`) with safe POSIX quoting.
 */
export function buildCloudExecCmd(params: {
	remoteDir: string;
	wsRel: string;
	bloodJobs: string;
	finalArgs: string[];
	env?: Record<string, string | undefined>;
	remotePathPrefix?: string;
}): string {
	const quotedArgs = params.finalArgs.map((a) => shellSingleQuote(a)).join(" ");
	const subDir = params.wsRel && params.wsRel !== "." ? `${params.remoteDir}/${params.wsRel}` : params.remoteDir;
	const subCd = shellSingleQuote(subDir);
	const forwarded = collectForwardedBloodEnv(params.env);
	let extraEnv = "";
	for (const [k, v] of Object.entries(forwarded)) {
		extraEnv += ` ${k}=${shellSingleQuote(v)}`;
	}
	const pathPrefix = params.remotePathPrefix || CLOUD_REMOTE_PATH_PREFIX;
	return `umask 022; export PATH="${pathPrefix}:$PATH" BLOOD_JOBS=${params.bloodJobs}${extraEnv}; cd ${subCd} && blood ${quotedArgs}`;
}

/**
 * Runs the remote Cloud VPS SSH command with:
 *   - ONE retry on a fresh non-multiplexed SSH connection when SSH exits 255 (`cloud transport dropped`).
 *   - ONE self-heal (`clearSlotState` + `mkdir -p` + full `rsync` + re-exec) when a skipped/inline-tar run
 *     reports a missing directory before launching the job.
 */
export function executeCloudWithRecovery(params: {
	host: string;
	remoteDir: string;
	baseExecCmd: string;
	remoteCmd: string;
	initialSshArgs: string[];
	freshSshArgs: string[];
	syncSkipped: boolean;
	inlineTarBuf: Buffer | null;
	syncMode: string;
	execSsh: (sshArgs: string[], cmd: string, stdinBuf: Buffer | null) => CloudExecResult;
	mkdirRemote: (sshArgs: string[]) => CloudExecResult;
	fullRsync: (sshArgs: string[], sshStr: string) => { ok: boolean; status: number | null; ms: number; usedFresh?: boolean };
	onClearSlot: () => void;
}): CloudRecoveryOutcome {
	let activeSshArgs = params.initialSshArgs;
	let activeSshStr = `ssh ${activeSshArgs.join(" ")}`;
	let syncSkipped = params.syncSkipped;
	let inlineTarBuf = params.inlineTarBuf;
	let syncMode = params.syncMode;
	let syncMsAdded = 0;
	let transportRetried = false;
	let slotHealed = false;

	const runWithFreshRetry = (cmd: string, stdinBuf: Buffer | null): CloudExecResult => {
		let r = params.execSsh(activeSshArgs, cmd, stdinBuf);
		if (r.status === 255 && !transportRetried) {
			transportRetried = true;
			activeSshArgs = params.freshSshArgs;
			activeSshStr = `ssh ${activeSshArgs.join(" ")}`;
			r = params.execSsh(activeSshArgs, cmd, stdinBuf);
		}
		return r;
	};

	const marker = "BS_SLOT_MISSING_" + randomBytes(16).toString("hex");
	const dir = params.remoteDir.replace(/'/g, "'\\''");
	const guarded =
		syncSkipped || inlineTarBuf
			? `if ! test -d '${dir}'; then echo '${marker}' >&2; exit 75; fi; ${params.remoteCmd}`
			: params.remoteCmd;
	let run = runWithFreshRetry(guarded, inlineTarBuf);
	if (run.status === 255 || run.signal === "SIGTERM" || run.signal === "SIGKILL") {
		if (inlineTarBuf) params.onClearSlot();
		return {
			run,
			activeSshArgs,
			activeSshStr,
			syncSkipped,
			inlineTarBuf,
			syncMode,
			syncMsAdded,
			transportRetried,
			slotHealed,
			fatalReason: "cloud transport dropped",
		};
	}

	if (guarded !== params.remoteCmd && run.status === 75 && !run.stdout && run.stderr === marker + "\n") {
		params.onClearSlot();
		syncSkipped = false;
		inlineTarBuf = null;
		let mk = params.mkdirRemote(activeSshArgs);
		if (mk.status === 255 && !transportRetried) {
			transportRetried = true;
			activeSshArgs = params.freshSshArgs;
			activeSshStr = `ssh ${activeSshArgs.join(" ")}`;
			mk = params.mkdirRemote(activeSshArgs);
		}
		const heal = params.fullRsync(activeSshArgs, activeSshStr);
		syncMsAdded += heal.ms;
		if (heal.usedFresh) {
			transportRetried = true;
			activeSshArgs = params.freshSshArgs;
			activeSshStr = `ssh ${activeSshArgs.join(" ")}`;
		}
		if (!heal.ok) {
			params.onClearSlot();
			return {
				run,
				activeSshArgs,
				activeSshStr,
				syncSkipped,
				inlineTarBuf,
				syncMode,
				syncMsAdded,
				transportRetried,
				slotHealed,
				fatalReason: `slot pruned remotely; heal rsync failed (${heal.status})`,
			};
		}
		slotHealed = true;
		syncMode = "self-heal-rsync";
		run = runWithFreshRetry(params.baseExecCmd, null);
		if (run.status === 255 || run.signal === "SIGTERM" || run.signal === "SIGKILL") {
			return {
				run,
				activeSshArgs,
				activeSshStr,
				syncSkipped,
				inlineTarBuf,
				syncMode,
				syncMsAdded,
				transportRetried,
				slotHealed,
				fatalReason: "cloud transport dropped",
			};
		}
	}

	return {
		run,
		activeSshArgs,
		activeSshStr,
		syncSkipped,
		inlineTarBuf,
		syncMode,
		syncMsAdded,
		transportRetried,
		slotHealed,
		fatalReason: null,
	};
}

export async function tryCloud(
	ctx: RouterContext,
	contentHash: string | null,
	pairedCheckHash: string | null,
	buildPlan: BuildPlan | undefined,
	onPrune: () => void,
	waitBudgetOverrideMs?: number,
): Promise<{ handled: boolean; exit: number; reason: string }> {
	const { host, key: cloudKey, workRoot } = getCloudConfig();
	if (!existsSync(cloudKey)) return { handled: false, exit: 255, reason: "no cloud ssh key" };
	if (!host) return { handled: false, exit: 255, reason: "no cloud host" };
	let syncSnap = computeSyncSnapshot(ctx.ws.root);
	const isTmpWs = ctx.ws.root.startsWith("/tmp/") || ctx.ws.root.startsWith("/var/tmp/");
	const extended = (loadavg()[0] || 0) >= 8 && process.env.BLOOD_LONG_WAIT !== "0";
	const waitBudgetMs = waitBudgetOverrideMs !== undefined ? waitBudgetOverrideMs : extended ? 60_000 : 20_000;
	const queuedAt = performance.now();

	const repoWarmCap = HEAVY_SHARD_REPOS.has(ctx.repoKey) ? 8 : Math.max(6, REPO_WARM_SLOTS);
	const fpMatch = isTmpWs ? null : findMatchingFpSlot(ctx.repoKey, syncSnap.treeFp);
	const preferred = isTmpWs ? process.pid % repoWarmCap : getStickyRepoSlot(ctx) % repoWarmCap;
	const repoLockPrefix = isTmpWs ? "bloodserver-tmp-slot" : `bloodserver-repo-${ctx.repoKey}`;
	const cancelled = () => existsSync(join(CONFIG_DIR, "OFF"));
	const slot = await acquireSlotWithWait(repoLockPrefix, repoWarmCap, fpMatch, preferred, waitBudgetMs, cancelled);
	if (slot === null) {
		return { handled: false, exit: 255, reason: cancelled() ? "offload disabled while queued" : "repo warm slots full" };
	}

	const remainingMs =
		extended || waitBudgetOverrideMs !== undefined
			? Math.max(0, waitBudgetMs - (performance.now() - queuedAt))
			: waitBudgetMs;
	const globalSlot = await acquireSlotWithWait(
		"bloodserver-cloud-slot",
		CLOUD_SLOTS,
		null,
		process.pid % CLOUD_SLOTS,
		remainingMs,
		cancelled,
	);
	if (globalSlot === null) {
		releaseSlot(repoLockPrefix, slot);
		return { handled: false, exit: 255, reason: cancelled() ? "offload disabled while queued" : "cloud slots full" };
	}

	const remoteDir = isTmpWs ? `${workRoot}/tmp-slot-${slot}` : `${workRoot}/warm/${ctx.repoKey}-slot-${slot}`;
	const slotFpFile = join(STATE_DIR, `slot-fp-${ctx.repoKey}-${slot}.txt`);
	let activeSshArgs = sshBaseArgs(globalSlot, cloudKey);
	let activeSshStr = `ssh ${activeSshArgs.join(" ")}`;
	const freshSshArgs = sshFreshArgs(cloudKey);
	const freshSshStr = `ssh ${freshSshArgs.join(" ")}`;
	const remoteOut = buildPlan ? `/tmp/bs-build-${process.pid}-${randomBytes(4).toString("hex")}.bin` : "";
	try {
		const queueMs = Math.round(performance.now() - queuedAt);
		if (!canOffload(ctx).ok) return { handled: false, exit: 255, reason: "offload disabled while queued" };
		if (performance.now() - ctx.startMs > 1000) {
			const current = computeContentHashes(ctx.ws.root, buildPlan, { ctx });
			contentHash = current.contentHash;
			pairedCheckHash = current.pairedCheckHash;
			syncSnap = computeSyncSnapshot(ctx.ws.root);
		}
		if (!isTmpWs) saveStickyRepoSlot(ctx, slot);
		ensureCloudPkgsSynced(host, activeSshStr, false);

		const tSync0 = performance.now();
		const fp = syncSnap.treeFp;
		const prevFp = existsSync(slotFpFile) ? readFileSync(slotFpFile, "utf8").trim() : "";
		let syncMs = 0;
		let syncSkipped = false;
		let syncMode = "rsync";
		let inlineTarBuf: Buffer | null = null;

		const runFullRsync = (
			_useSshArgs: string[],
			useSshStr: string,
		): { ok: boolean; status: number | null; ms: number; usedFresh: boolean } => {
			const t0 = performance.now();
			const buildArgs = (sStr: string) => [
				"-rlpt",
				"--omit-dir-times",
				"--delete",
				"--mkpath",
				"--exclude=.git/",
				"--exclude=.blood/",
				"--exclude=build/",
				"--exclude=target/",
				"--exclude=node_modules/",
				"--exclude=.cache/",
				"--exclude=dist/",
				"--exclude=.env",
				"--exclude=.env.*",
				"--exclude=*.key",
				"--exclude=*.pem",
				"-e",
				sStr,
				`${ctx.ws.root}/`,
				`${host}:${remoteDir}/`,
			];
			let sync = spawnSync("rsync", buildArgs(useSshStr), { cwd: "/", encoding: "utf8", timeout: 45_000 });
			let usedFresh = false;
			if (sync.status !== 0 && (sync.status === 255 || sync.status === 12) && useSshStr !== freshSshStr) {
				usedFresh = true;
				sync = spawnSync("rsync", buildArgs(freshSshStr), { cwd: "/", encoding: "utf8", timeout: 45_000 });
			} else if (
				sync.status !== 0 &&
				(sync.status === 20 || sync.status === 23 || sync.status === 24 || sync.status === 30)
			) {
				sync = spawnSync("rsync", buildArgs(useSshStr), { cwd: "/", encoding: "utf8", timeout: 45_000 });
			}
			const elapsed = Math.round(performance.now() - t0);
			if (sync.status === 0 && fp && !isTmpWs) {
				try { writeFileSync(slotFpFile, `${fp}\n`, { mode: 0o600 }); } catch {}
				saveSlotManifest(ctx.repoKey, slot, syncSnap.manifest);
			}
			return { ok: sync.status === 0, status: sync.status, ms: elapsed, usedFresh };
		};

		if (!isTmpWs && fp && fp === prevFp) {
			syncSkipped = true;
			syncMode = "skip";
		} else {
			const deltaFiles =
				!isTmpWs && prevFp
					? computeDeltaFiles(loadSlotManifest(ctx.repoKey, slot), syncSnap.manifest, syncSnap.sizes)
					: null;
			if (deltaFiles) {
				const tarRes = spawnSync("tar", ["-cf", "-", "--", ...deltaFiles], {
					cwd: ctx.ws.root,
					maxBuffer: 2 << 20,
					timeout: 5000,
				});
				if (tarRes.status === 0 && tarRes.stdout && tarRes.stdout.length > 0 && tarRes.stdout.length <= 1024 * 1024) {
					inlineTarBuf = tarRes.stdout;
					syncMode = `inline-tar(${deltaFiles.length})`;
					syncMs = Math.round(performance.now() - tSync0);
				}
			}

			if (!inlineTarBuf) {
				const rs = runFullRsync(activeSshArgs, activeSshStr);
				syncMs = rs.ms;
				if (rs.usedFresh) {
					activeSshArgs = freshSshArgs;
					activeSshStr = freshSshStr;
				}
				if (!rs.ok) {
					clearSlotState(ctx.repoKey, slot);
					return { handled: false, exit: 255, reason: `cloud rsync failed (${rs.status})` };
				}
			}
		}

		const active = countActiveSlots("bloodserver-cloud-slot", CLOUD_SLOTS);
		const bloodJobs = active <= 2 ? "6" : active <= 5 ? "4" : "2";
		const finalArgs = buildPlan
			? buildPlan.rewrittenArgs.map((a) => (a === "__BS_REMOTE_OUT__" ? remoteOut : a))
			: ctx.args;
		const baseExecCmd = buildCloudExecCmd({
			remoteDir,
			wsRel: ctx.ws.rel,
			bloodJobs,
			finalArgs,
			env: process.env,
		});
		const remoteCmd = inlineTarBuf
			? `tar -xf - -C ${shellSingleQuote(remoteDir)} || exit 74; ${baseExecCmd}`
			: baseExecCmd;

		const tExec0 = performance.now();
		const recovery = executeCloudWithRecovery({
			host,
			remoteDir,
			baseExecCmd,
			remoteCmd,
			initialSshArgs: activeSshArgs,
			freshSshArgs,
			syncSkipped,
			inlineTarBuf,
			syncMode,
			execSsh: (sArgs, cmd, stdinBuf) => {
				const r = stdinBuf
					? spawnSync("ssh", [...sArgs, host, cmd], {
							cwd: "/",
							input: stdinBuf,
							encoding: "utf8",
							maxBuffer: 16 << 20,
							timeout: 300_000,
						})
					: spawnSync("ssh", ["-n", ...sArgs, host, cmd], {
							cwd: "/",
							encoding: "utf8",
							maxBuffer: 16 << 20,
							timeout: 300_000,
						});
				return { status: r.status, signal: r.signal, stdout: r.stdout || "", stderr: r.stderr || "" };
			},
			mkdirRemote: (sArgs) => {
				const r = spawnSync("ssh", ["-n", ...sArgs, host, `mkdir -p ${shellSingleQuote(remoteDir)}`], {
					cwd: "/",
					encoding: "utf8",
					timeout: 15_000,
				});
				return { status: r.status, signal: r.signal, stdout: r.stdout || "", stderr: r.stderr || "" };
			},
			fullRsync: (sArgs, sStr) => runFullRsync(sArgs, sStr),
			onClearSlot: () => clearSlotState(ctx.repoKey, slot),
		});

		activeSshArgs = recovery.activeSshArgs;
		activeSshStr = recovery.activeSshStr;
		syncSkipped = recovery.syncSkipped;
		inlineTarBuf = recovery.inlineTarBuf;
		syncMode = recovery.syncMode;
		syncMs += recovery.syncMsAdded;

		if (recovery.fatalReason) {
			return { handled: false, exit: 255, reason: recovery.fatalReason };
		}

		let run: CloudExecResult = recovery.run;
		const combined = `${run.stdout || ""}\n${run.stderr || ""}`;

		if (inlineTarBuf && run.status !== 0) {
			clearSlotState(ctx.repoKey, slot);
		} else if (inlineTarBuf) {
			if (fp) {
				try { writeFileSync(slotFpFile, `${fp}\n`, { mode: 0o600 }); } catch {}
			}
			saveSlotManifest(ctx.repoKey, slot, syncSnap.manifest);
		}

		if ((run.status ?? 1) !== 0 && isMissingPkgCacheError(combined)) {
			try { rmSync(PKGS_STAMP, { force: true }); } catch {}
			ensureCloudPkgsSynced(host, activeSshStr, true);
			const r1 = spawnSync("ssh", ["-n", ...activeSshArgs, host, baseExecCmd], {
				cwd: "/",
				encoding: "utf8",
				maxBuffer: 16 << 20,
				timeout: 300_000,
			});
			run = { status: r1.status, signal: r1.signal, stdout: r1.stdout || "", stderr: r1.stderr || "" };
			const retryOut = `${run.stdout || ""}\n${run.stderr || ""}`;
			if ((run.status ?? 1) !== 0 && isMissingPkgCacheError(retryOut)) {
				const subCd = shellSingleQuote(ctx.ws.rel && ctx.ws.rel !== "." ? `${remoteDir}/${ctx.ws.rel}` : remoteDir);
				spawnSync(
					"ssh",
					[
						"-n",
						...activeSshArgs,
						host,
						`umask 022; export PATH="${CLOUD_REMOTE_PATH_PREFIX}:$PATH"; cd ${subCd} && blood pkg fetch >/dev/null 2>&1`,
					],
					{ cwd: "/", encoding: "utf8", timeout: 60_000 },
				);
				const r2 = spawnSync("ssh", ["-n", ...activeSshArgs, host, baseExecCmd], {
					cwd: "/",
					encoding: "utf8",
					maxBuffer: 16 << 20,
					timeout: 300_000,
				});
				run = { status: r2.status, signal: r2.signal, stdout: r2.stdout || "", stderr: r2.stderr || "" };
			}
		}

		const code = run.status ?? 1;
		const combined2 = `${run.stdout || ""}\n${run.stderr || ""}`;
		if (code !== 0 && (isMissingPkgCacheError(combined2) || isMissingHostToolchainError(combined2))) {
			if (remoteOut) {
				const rmErr = spawn("ssh", ["-n", ...activeSshArgs, host, `rm -f ${shellSingleQuote(remoteOut)}`], {
					cwd: "/",
					detached: true,
					stdio: "ignore",
				});
				rmErr.unref();
			}
			return { handled: false, exit: code, reason: "cloud dep/env fallback to local" };
		}

		let fetchMs = 0;
		if (buildPlan && code === 0) {
			const tFetch0 = performance.now();
			mkdirSync(dirname(buildPlan.localOut), { recursive: true });
			const tmpLocal = `${buildPlan.localOut}.bs-tmp.${process.pid}`;
			const sshQuoted = activeSshArgs.map((s) => shellSingleQuote(s)).join(" ");
			const pullStreamCmd = `ssh -n ${sshQuoted} ${shellSingleQuote(host)} "zstd -1 -q -c '${remoteOut}'" | zstd -d -q -o ${shellSingleQuote(tmpLocal)}`;
			let pulledOk = false;
			for (let attempt = 0; attempt < 2 && !pulledOk; attempt++) {
				const pull = spawnSync("/bin/sh", ["-c", pullStreamCmd], { cwd: "/", encoding: "utf8", timeout: 45_000 });
				if (pull.status === 0 && existsSync(tmpLocal) && statSync(tmpLocal).size > 0) {
					pulledOk = true;
				} else {
					try { rmSync(tmpLocal, { force: true }); } catch {}
				}
			}
			if (!pulledOk) {
				const scp = spawnSync("scp", [...activeSshArgs, `${host}:${remoteOut}`, tmpLocal], {
					cwd: "/",
					encoding: "utf8",
					timeout: 45_000,
				});
				if (scp.status === 0 && existsSync(tmpLocal) && statSync(tmpLocal).size > 0) {
					pulledOk = true;
				} else {
					try { rmSync(tmpLocal, { force: true }); } catch {}
				}
			}
			const rmChild = spawn("ssh", ["-n", ...activeSshArgs, host, `rm -f ${shellSingleQuote(remoteOut)}`], {
				cwd: "/",
				detached: true,
				stdio: "ignore",
			});
			rmChild.unref();
			fetchMs = Math.round(performance.now() - tFetch0);
			if (!pulledOk) {
				return { handled: false, exit: 255, reason: "cloud build stream pull failed" };
			}
			chmodSync(tmpLocal, 0o755);
			renameSync(tmpLocal, buildPlan.localOut);
			saveBuildArtifactCache(ctx, contentHash, buildPlan, run.stdout || "", run.stderr || "", remoteOut);
		} else if (remoteOut) {
			const rmChild = spawn("ssh", ["-n", ...activeSshArgs, host, `rm -f ${shellSingleQuote(remoteOut)}`], {
				cwd: "/",
				detached: true,
				stdio: "ignore",
			});
			rmChild.unref();
		}

		const execMs = Math.round(performance.now() - tExec0);
		const outText = buildPlan ? formatBuildOutput(ctx.cwd, run.stdout || "", remoteOut, buildPlan.localOut) : (run.stdout || "");
		const errText = buildPlan ? formatBuildOutput(ctx.cwd, run.stderr || "", remoteOut, buildPlan.localOut) : (run.stderr || "");
		if (code === 0 && (ctx.subcmd === "check" || ctx.subcmd === "test")) {
			saveVerdictCache(ctx.subcmd, contentHash, outText, errText);
			if (pairedCheckHash) saveVerdictCache("check", pairedCheckHash, "ok: check\n", "");
		}
		if (outText) process.stdout.write(outText);
		if (errText) process.stderr.write(errText);
		logRun(ctx, "cloud-vps", code, `warm-${ctx.repoKey}-slot-${slot}`, {
			queueMs,
			syncMs,
			syncMode,
			syncSkipped,
			execMs,
			fetchMs,
			bloodJobs,
			...(recovery.transportRetried ? { transportRetried: true } : {}),
			...(recovery.slotHealed ? { slotHealed: true } : {}),
		});
		onPrune();
		return { handled: true, exit: code, reason: `cloud warm-${ctx.repoKey}-slot-${slot}` };
	} finally {
		releaseSlot(repoLockPrefix, slot);
		releaseSlot("bloodserver-cloud-slot", globalSlot);
	}
}
