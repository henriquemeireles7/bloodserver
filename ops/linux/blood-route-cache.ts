/**
 * Verdict cache, build artifact cache, sync snapshot, and offload eligibility/build plan helpers.
 */
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
	BUILD_CACHE_DIR,
	type BuildPlan,
	CONFIG_DIR,
	logRun,
	type RouterContext,
	SKIP_DIRS,
	type SyncSnapshot,
	VERDICT_DIR,
} from "./blood-route-common.ts";

export function computeSyncSnapshot(rootDir: string): SyncSnapshot {
	const hTree = new Bun.CryptoHasher("sha256");
	const manifest: Record<string, string> = {};
	const sizes: Record<string, number> = {};
	let treeCount = 0;

	const stack: Array<{ dir: string; rel: string }> = [{ dir: rootDir, rel: "" }];
	while (stack.length > 0) {
		const { dir, rel: dirRel } = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return { treeFp: null, manifest: null, sizes: null };
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const e of entries) {
			if (SKIP_DIRS.has(e.name)) continue;
			if (e.name === ".env" || e.name.startsWith(".env.") || e.name.endsWith(".key") || e.name.endsWith(".pem")) {
				continue;
			}
			const full = join(dir, e.name);
			const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
			if (e.isDirectory()) {
				stack.push({ dir: full, rel });
			} else if (e.isFile()) {
				treeCount++;
				if (treeCount > 5000) return { treeFp: null, manifest: null, sizes: null };
				try {
					const st = statSync(full);
					const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
					hTree.update(rel);
					hTree.update(`:${sig}\n`);
					manifest[rel] = sig;
					sizes[rel] = st.size;
				} catch {
					return { treeFp: null, manifest: null, sizes: null };
				}
			}
		}
	}
	return { treeFp: hTree.digest("hex").slice(0, 24), manifest, sizes };
}

export function tryVerdictCacheHit(ctx: RouterContext, contentHash: string | null): boolean {
	if (!contentHash || (ctx.subcmd !== "check" && ctx.subcmd !== "test")) return false;
	const f = join(VERDICT_DIR, `${ctx.subcmd}-${contentHash}.json`);
	const ttlMs = ctx.subcmd === "check" ? 60 * 60_000 : 30 * 60_000;
	try {
		const v = JSON.parse(readFileSync(f, "utf8"));
		if (v.exit !== 0 || Date.now() - (v.at || 0) > ttlMs) return false;
		if (v.stdout) process.stdout.write(v.stdout);
		if (v.stderr) process.stderr.write(v.stderr);
		logRun(ctx, "verdict-cache", 0, `${ctx.subcmd}-content-hash-hit`);
		return true;
	} catch {
		return false;
	}
}

export function saveVerdictCache(kind: string, contentHash: string | null, stdout: string, stderr: string) {
	if (!contentHash || (kind !== "check" && kind !== "test")) return;
	const f = join(VERDICT_DIR, `${kind}-${contentHash}.json`);
	try {
		const tmp = `${f}.${process.pid}`;
		writeFileSync(tmp, JSON.stringify({ at: Date.now(), exit: 0, stdout, stderr }), { mode: 0o600 });
		renameSync(tmp, f);
	} catch {}
}

export function formatBuildOutput(cwd: string, text: string, remoteOut: string, localOut: string): string {
	if (!text || !remoteOut) return text;
	const displayOut = relative(cwd, localOut) || localOut;
	return text.split(remoteOut).join(displayOut);
}

export function tryBuildArtifactCacheHit(
	ctx: RouterContext,
	contentHash: string | null,
	buildPlan?: BuildPlan,
): boolean {
	if (!contentHash || ctx.subcmd !== "build" || !buildPlan) return false;
	const metaPath = join(BUILD_CACHE_DIR, `${contentHash}.json`);
	const binPath = join(BUILD_CACHE_DIR, `${contentHash}.bin`);
	try {
		const meta = JSON.parse(readFileSync(metaPath, "utf8"));
		if (meta.exit !== 0 || Date.now() - (meta.at || 0) > 24 * 60 * 60_000) return false;
		const st = statSync(binPath);
		if (st.size === 0 || (meta.size && st.size !== meta.size)) return false;
		mkdirSync(dirname(buildPlan.localOut), { recursive: true });
		const tmpLocal = `${buildPlan.localOut}.bs-cache.${process.pid}`;
		copyFileSync(binPath, tmpLocal);
		chmodSync(tmpLocal, 0o755);
		renameSync(tmpLocal, buildPlan.localOut);
		const displayOut = relative(ctx.cwd, buildPlan.localOut) || buildPlan.localOut;
		const outText = meta.stdout ? String(meta.stdout).split("__BS_LOCAL_OUT__").join(displayOut) : "";
		const errText = meta.stderr ? String(meta.stderr).split("__BS_LOCAL_OUT__").join(displayOut) : "";
		if (outText) process.stdout.write(outText);
		if (errText) process.stderr.write(errText);
		logRun(ctx, "build-cache", 0, "build-artifact-hit", { bytes: st.size });
		return true;
	} catch {
		return false;
	}
}

export function saveBuildArtifactCache(
	ctx: RouterContext,
	contentHash: string | null,
	buildPlan: BuildPlan | undefined,
	stdout: string,
	stderr: string,
	remoteOut: string,
) {
	if (!contentHash || ctx.subcmd !== "build" || !buildPlan) return;
	try {
		const st = statSync(buildPlan.localOut);
		if (st.size === 0 || st.size > 64 * 1024 * 1024) return;
		const binPath = join(BUILD_CACHE_DIR, `${contentHash}.bin`);
		const metaPath = join(BUILD_CACHE_DIR, `${contentHash}.json`);
		const tmpBin = `${binPath}.${process.pid}`;
		const tmpMeta = `${metaPath}.${process.pid}`;
		copyFileSync(buildPlan.localOut, tmpBin);
		chmodSync(tmpBin, 0o755);
		renameSync(tmpBin, binPath);
		const normOut = remoteOut ? stdout.split(remoteOut).join("__BS_LOCAL_OUT__") : stdout;
		const normErr = remoteOut ? stderr.split(remoteOut).join("__BS_LOCAL_OUT__") : stderr;
		writeFileSync(
			tmpMeta,
			JSON.stringify({ at: Date.now(), exit: 0, size: st.size, stdout: normOut, stderr: normErr }),
			{ mode: 0o600 },
		);
		renameSync(tmpMeta, metaPath);
	} catch {}
}

function inferDefaultBuildOutput(ctx: RouterContext): string | null {
	try {
		const VALUE_FLAGS = new Set([
			"-o", "--out", "--output", "--emit", "--opt", "--lto", "--pgo", "--target",
			"--db", "--slot", "--store-branch", "--color", "--format", "--emit-header", "--rt-prefix", "--state-type",
		]);
		const positionals: string[] = [];
		for (let i = 1; i < ctx.args.length; i++) {
			const a = ctx.args[i]!;
			if (VALUE_FLAGS.has(a)) {
				i++;
				continue;
			}
			if (a.startsWith("-")) continue;
			positionals.push(a);
		}
		const candidates: string[] = [];
		if (positionals.length > 0) {
			const subPkg = resolve(ctx.cwd, positionals[0]!, "package.blood");
			if (existsSync(subPkg)) candidates.push(subPkg);
		}
		const cwdPkg = join(ctx.cwd, "package.blood");
		if (existsSync(cwdPkg)) candidates.push(cwdPkg);

		for (const pkgPath of candidates) {
			const txt = readFileSync(pkgPath, "utf8");
			const mName = /\bname\s*[:=]\s*"([A-Za-z0-9._-]+)"/.exec(txt);
			if (!mName) continue;
			if (positionals.length === 0 && !/\bentry\s*[:=]\s*"[^"]+"/.test(txt)) continue;
			return resolve(ctx.cwd, mName[1]!);
		}

		const wsFile = join(ctx.ws.root, "workspace.blood");
		if (existsSync(wsFile)) {
			const first = positionals[0] || "";
			const entryPrefix = first.includes(".") ? first.slice(0, first.indexOf(".")) : first;
			const wsTxt = readFileSync(wsFile, "utf8");
			const binaryMembers: string[] = [];
			for (const m of wsTxt.matchAll(/"([^"]+)"/g)) {
				const mem = m[1]!;
				if (mem.includes("..") || mem.startsWith("/") || mem.includes("0.0.")) continue;
				const memPkg = resolve(ctx.ws.root, mem, "package.blood");
				if (!existsSync(memPkg)) continue;
				const txt = readFileSync(memPkg, "utf8");
				const mName = /\bname\s*[:=]\s*"([A-Za-z0-9._-]+)"/.exec(txt);
				const mEntry = /\bentry\s*[:=]\s*"([^"]+)"/.exec(txt);
				if (mName && mEntry) binaryMembers.push(mName[1]!);
				if (
					first &&
					mName &&
					((mEntry && mEntry[1] === first) || mName[1] === entryPrefix || basename(mem) === entryPrefix)
				) {
					return resolve(ctx.cwd, mName[1]!);
				}
			}
			if (!first && binaryMembers.length === 1) {
				return resolve(ctx.cwd, binaryMembers[0]!);
			}
		}
		return null;
	} catch {
		return null;
	}
}

export function parseRemoteBuildPlan(ctx: RouterContext): BuildPlan | null {
	let outPath = "";
	const rewritten: string[] = [];
	for (let i = 0; i < ctx.args.length; i++) {
		const a = ctx.args[i]!;
		if (a === "--target" || a.startsWith("--target=")) {
			const val = a === "--target" ? ctx.args[i + 1] || "" : a.slice("--target=".length);
			if (val && !val.includes("x86_64") && !val.includes("linux")) return null;
		}
		if (a === "--emit-header" || a.startsWith("--emit-header=") || a === "--pgo" || a.startsWith("--pgo=")) {
			return null;
		}
		if (a === "-o" || a === "--out" || a === "--output") {
			if (i + 1 >= ctx.args.length) return null;
			outPath = ctx.args[i + 1]!;
			rewritten.push("-o", "__BS_REMOTE_OUT__");
			i++;
			continue;
		}
		if (a.startsWith("-o=")) {
			outPath = a.slice(3);
			rewritten.push("-o", "__BS_REMOTE_OUT__");
			continue;
		}
		if (a.startsWith("--out=")) {
			outPath = a.slice(6);
			rewritten.push("-o", "__BS_REMOTE_OUT__");
			continue;
		}
		rewritten.push(a);
	}
	if (!outPath) {
		const inferred = inferDefaultBuildOutput(ctx);
		if (!inferred) return null;
		rewritten.push("-o", "__BS_REMOTE_OUT__");
		return { localOut: inferred, rewrittenArgs: rewritten };
	}
	return { localOut: resolve(ctx.cwd, outPath), rewrittenArgs: rewritten };
}

function hasLocalPathDep(dir: string): boolean {
	for (const f of ["package.blood", "workspace.blood"]) {
		const p = join(dir, f);
		if (existsSync(p)) {
			try {
				const txt = readFileSync(p, "utf8");
				if (txt.includes('"../') || txt.includes("'../") || txt.includes('"/home/') || txt.includes("'/home/")) {
					return true;
				}
			} catch {}
		}
	}
	return false;
}

export function canOffload(ctx: RouterContext): { ok: boolean; reason: string; buildPlan?: BuildPlan } {
	if (process.env.BLOOD_LOCAL === "1") return { ok: false, reason: "BLOOD_LOCAL=1" };
	if (existsSync(join(CONFIG_DIR, "OFF"))) return { ok: false, reason: "global OFF switch" };
	if (ctx.subcmd !== "check" && ctx.subcmd !== "test" && ctx.subcmd !== "build" && ctx.subcmd !== "bench") {
		return { ok: false, reason: `subcmd=${ctx.subcmd}` };
	}
	if (!existsSync(join(ctx.cwd, "package.blood")) && !existsSync(join(ctx.cwd, "workspace.blood"))) {
		return { ok: false, reason: "no blood manifest" };
	}
	if (ctx.subcmd === "test" && existsSync(join(ctx.ws.root, ".blood-local-test"))) {
		return { ok: false, reason: "explicit .blood-local-test marker" };
	}
	if (hasLocalPathDep(ctx.cwd) || (ctx.ws.root !== ctx.cwd && hasLocalPathDep(ctx.ws.root))) {
		return { ok: false, reason: "local path dep" };
	}
	if (ctx.subcmd === "build") {
		const bp = parseRemoteBuildPlan(ctx);
		if (!bp) return { ok: false, reason: "build without inferable output or non-linux target" };
		return { ok: true, reason: "eligible-build", buildPlan: bp };
	}
	for (const a of ctx.args) {
		if (a === "-o" || a === "--out" || a === "--output" || a.startsWith("--out=")) {
			return { ok: false, reason: "writes output path" };
		}
	}
	return { ok: true, reason: "eligible" };
}
