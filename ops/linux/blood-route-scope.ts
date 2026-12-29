/**
 * Scoped content hashing, clot.json fixture-input awareness, .Fs capability fallback,
 * and --slot argument normalization for blood-route.ts.
 *
 * Speed Round 1: collapseScopePrefixes() eliminates duplicate overlapping directory walks
 * and double-hashing, tracks `rel` directly during DFS (zero `path.relative()` calls per file),
 * and replaces `existsSync + statSync` double syscalls with single `statSync`.
 *
 * Speed Round 2: mtime+size memoized `clot.json` pre-tokenized step cache, single-pass
 * `workspace.blood` + `package.blood` graph/capability loader (eliminates double reads of
 * every `package.blood` for deps + `.Fs` check), and mtime-keyed `fileHashCache` memoization.
 */
import {
	existsSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
	type BuildPlan,
	CACHE_VALUE_FLAGS,
	type FileHashCacheEntry,
	HASH_CACHE_DIR,
	NON_CACHEABLE_TEST_FLAGS,
	resolveRepoKey,
	type RouterContext,
	sha256Hex,
	SKIP_DIRS,
	TEXT_ASSET_EXTS,
	TOP_LEVEL_FIXTURE_DIRS,
} from "./blood-route-common.ts";

const ROOT_DOC_IGNORE = new Set([
	"README.md",
	"AGENTS.md",
	"DECISIONS.md",
	"CHANGELOG.md",
	"LICENSE",
	"LICENSE.md",
	"CONTRIBUTING.md",
]);

type ParsedClotStep = {
	tokens: Set<string>;
	inputs: string[];
	fullWorkspace: boolean;
};

type ClotCacheEntry = {
	mtimeMs: number;
	size: number;
	steps: ParsedClotStep[];
};

type WorkspaceGraphCacheEntry = {
	wsMtimeMs: number;
	wsSize: number;
	pkgStamps: Map<string, string>;
	nameToDir: Map<string, string>;
	dirDeps: Map<string, string[]>;
	dirHasFs: Map<string, boolean>;
};

type HashFileMemEntry = {
	mtimeMs: number;
	size: number;
	data: Record<string, FileHashCacheEntry>;
};

const clotStepCache = new Map<string, ClotCacheEntry>();
const wsGraphCache = new Map<string, WorkspaceGraphCacheEntry>();
const hashFileMemCache = new Map<string, HashFileMemEntry>();

function hashCachePath(rootDir: string, ctx?: RouterContext): string {
	const rKey = ctx && rootDir === ctx.ws.root ? ctx.repoKey : resolveRepoKey(rootDir);
	const rHash = ctx && rootDir === ctx.ws.root ? ctx.wsHash : sha256Hex(rootDir).slice(0, 10);
	return join(HASH_CACHE_DIR, `${rKey}-${rHash}.json`);
}

function loadFileHashCache(rootDir: string, ctx?: RouterContext): Record<string, FileHashCacheEntry> {
	const p = hashCachePath(rootDir, ctx);
	try {
		const st = statSync(p);
		const cached = hashFileMemCache.get(p);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
			return cached.data;
		}
		const raw = JSON.parse(readFileSync(p, "utf8"));
		if (raw && typeof raw === "object") {
			const data = raw as Record<string, FileHashCacheEntry>;
			hashFileMemCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, data });
			return data;
		}
	} catch {}
	return {};
}

function saveFileHashCache(rootDir: string, cache: Record<string, FileHashCacheEntry>, ctx?: RouterContext) {
	const p = hashCachePath(rootDir, ctx);
	try {
		if (Object.keys(cache).length > 6000) return;
		const tmp = `${p}.${process.pid}`;
		writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
		renameSync(tmp, p);
		const st = statSync(p);
		hashFileMemCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, data: cache });
	} catch {}
}

function fileExt(name: string): string {
	const idx = name.lastIndexOf(".");
	return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

export function isCacheableCommand(
	buildPlan?: BuildPlan,
	rawArgs: string[] = process.argv.slice(2),
	forSubcmd: string = rawArgs[0] || "",
	rootDir: string = process.cwd(),
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (env.BLOOD_NO_VERDICT_CACHE === "1") return false;
	if (forSubcmd === "check") {
		for (const a of rawArgs) {
			if (a === "--self-profile" || a === "--json" || a.startsWith("--self-profile")) return false;
		}
		return true;
	}
	if (forSubcmd === "test") {
		if (env.BLOOD_TEST_PROFILE === "1") return false;
		if (existsSync(join(rootDir, ".blood-local-test"))) return false;
		for (const a of rawArgs) {
			const base = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
			if (NON_CACHEABLE_TEST_FLAGS.has(base)) return false;
		}
		return true;
	}
	if (forSubcmd === "build" && buildPlan) {
		return true;
	}
	return false;
}

export function normalizedCacheArgs(
	buildPlan?: BuildPlan,
	rawArgs: string[] = process.argv.slice(2),
	forSubcmd: string = rawArgs[0] || "",
): string[] {
	const src = forSubcmd === "build" && buildPlan ? buildPlan.rewrittenArgs : rawArgs;
	const out: string[] = [];
	for (let i = 0; i < src.length; i++) {
		const a = src[i]!;
		if (i === 0) {
			out.push(a);
			continue;
		}
		if (forSubcmd === "build" && a === "-o" && src[i + 1] === "__BS_REMOTE_OUT__") {
			i++;
			continue;
		}
		if (a === "--slot") {
			if (i + 1 < src.length) i++;
			continue;
		}
		if (a.startsWith("--slot=")) {
			continue;
		}
		if (CACHE_VALUE_FLAGS.has(a)) {
			out.push(a);
			if (i + 1 < src.length) out.push(src[++i]!);
			continue;
		}
		if (a.startsWith("-")) {
			out.push(a);
			continue;
		}
		const norm = a.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "") || ".";
		out.push(norm);
	}
	return out;
}

function normalizeScopeInputPath(raw: string): string | null {
	const trimmed = raw.trim().replace(/^['"]|['"]$/g, "");
	if (!trimmed || trimmed.startsWith("/") || trimmed.includes("..") || trimmed.includes("\0")) return null;
	let p = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	if (!p || p === ".") return ".";
	const globIdx = p.search(/[*?\[]/);
	if (globIdx >= 0) {
		const slashIdx = p.lastIndexOf("/", globIdx);
		if (slashIdx <= 0) return ".";
		p = p.slice(0, slashIdx);
	}
	return p || ".";
}

/**
 * Deduplicates and sorts scope prefixes while removing any nested prefix already
 * covered by an ancestor directory prefix (e.g., `packages/registry-parity/src/gen`
 * inside `packages/registry-parity`).
 */
export function collapseScopePrefixes(prefixes: string[]): string[] {
	const cleaned: string[] = [];
	for (const raw of prefixes) {
		const norm = normalizeScopeInputPath(raw);
		if (norm && norm !== ".") cleaned.push(norm);
	}
	cleaned.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const collapsed: string[] = [];
	for (const p of cleaned) {
		if (collapsed.length > 0) {
			const prev = collapsed[collapsed.length - 1]!;
			if (p === prev || p.startsWith(`${prev}/`)) continue;
		}
		collapsed.push(p);
	}
	return collapsed;
}

function loadClotTestSteps(rootDir: string): ParsedClotStep[] {
	const clotPath = join(rootDir, "clot.json");
	let st;
	try {
		st = statSync(clotPath);
	} catch {
		clotStepCache.delete(rootDir);
		return [];
	}
	const prev = clotStepCache.get(rootDir);
	if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && Date.now() - st.mtimeMs >= 1000) {
		return prev.steps;
	}
	const steps: ParsedClotStep[] = [];
	try {
		const raw = JSON.parse(readFileSync(clotPath, "utf8")) as {
			steps?: Array<{ cmd?: string; inputs?: unknown }>;
		};
		if (Array.isArray(raw.steps)) {
			for (const step of raw.steps) {
				if (typeof step?.cmd !== "string") continue;
				if (!/\bblood\s+test\b/.test(step.cmd) && !/\btest[-_.]?shard\b/.test(step.cmd)) continue;
				if (!Array.isArray(step.inputs) || step.inputs.length === 0) continue;
				const tokens = new Set(
					step.cmd
						.split(/[\s;&|]+/)
						.map((t) => t.replace(/^['"]|['"]$/g, "").replace(/^(?:\.\/)+/, "").replace(/\/+$/, ""))
						.filter(Boolean),
				);
				const inputs: string[] = [];
				let fullWorkspace = false;
				for (const inp of step.inputs) {
					if (typeof inp !== "string") continue;
					const norm = normalizeScopeInputPath(inp);
					if (norm === ".") fullWorkspace = true;
					else if (norm) inputs.push(norm);
				}
				steps.push({ tokens, inputs, fullWorkspace });
			}
		}
	} catch {}
	clotStepCache.set(rootDir, { mtimeMs: st.mtimeMs, size: st.size, steps });
	return steps;
}

type ClotStepMatch = {
	inputs: string[];
	coveredTargets: Set<string>;
	fullWorkspace: boolean;
};

function readClotTestStepInputs(rootDir: string, targetDirs: string[]): ClotStepMatch {
	const inputs: string[] = [];
	const coveredTargets = new Set<string>();
	let fullWorkspace = false;
	const steps = loadClotTestSteps(rootDir);
	for (const step of steps) {
		let matchedAny = false;
		for (const t of targetDirs) {
			if (step.tokens.has(t)) {
				coveredTargets.add(t);
				matchedAny = true;
			}
		}
		if (!matchedAny) continue;
		if (step.fullWorkspace) fullWorkspace = true;
		for (const inp of step.inputs) inputs.push(inp);
	}
	return { inputs, coveredTargets, fullWorkspace };
}

function loadWorkspaceGraph(rootDir: string): WorkspaceGraphCacheEntry | null {
	const wsFile = join(rootDir, "workspace.blood");
	let wsSt;
	try {
		wsSt = statSync(wsFile);
	} catch {
		wsGraphCache.delete(rootDir);
		return null;
	}
	const prev = wsGraphCache.get(rootDir);
	const nowMs = Date.now();
	if (prev && prev.wsMtimeMs === wsSt.mtimeMs && prev.wsSize === wsSt.size && nowMs - wsSt.mtimeMs >= 1000) {
		let valid = true;
		for (const [dir, stamp] of prev.pkgStamps) {
			try {
				const pst = statSync(join(rootDir, dir, "package.blood"));
				if (`${pst.size}:${pst.mtimeMs}` !== stamp || nowMs - pst.mtimeMs < 1000) {
					valid = false;
					break;
				}
			} catch {
				valid = false;
				break;
			}
		}
		if (valid) return prev;
	}

	try {
		const wsTxt = readFileSync(wsFile, "utf8");
		const pkgStamps = new Map<string, string>();
		const nameToDir = new Map<string, string>();
		const dirDeps = new Map<string, string[]>();
		const dirHasFs = new Map<string, boolean>();

		for (const m of wsTxt.matchAll(/"([^"]+)"/g)) {
			const dir = m[1]!;
			if (dir.includes("..") || dir.startsWith("/") || dir.includes("0.0.")) continue;
			const pkgPath = join(rootDir, dir, "package.blood");
			let pst;
			try {
				pst = statSync(pkgPath);
			} catch {
				continue;
			}
			pkgStamps.set(dir, `${pst.size}:${pst.mtimeMs}`);
			const txt = readFileSync(pkgPath, "utf8");
			const mName = /\bname\s*:\s*"([^"]+)"/.exec(txt);
			if (mName) nameToDir.set(mName[1]!, dir);
			const deps: string[] = [];
			for (const dm of txt.matchAll(/Dep\s*\{[^}]*\bname\s*:\s*"([^"]+)"/g)) {
				deps.push(dm[1]!);
			}
			dirDeps.set(dir, deps);
			dirHasFs.set(dir, /^\s*(?:test_)?caps\s*:\s*\[[^\]]*\.Fs\b/m.test(txt));
		}
		const entry: WorkspaceGraphCacheEntry = {
			wsMtimeMs: wsSt.mtimeMs,
			wsSize: wsSt.size,
			pkgStamps,
			nameToDir,
			dirDeps,
			dirHasFs,
		};
		wsGraphCache.set(rootDir, entry);
		return entry;
	} catch {
		return null;
	}
}

function resolveTransitivePkgDirs(graph: WorkspaceGraphCacheEntry | null, startDirs: string[]): string[] | null {
	if (!graph) return null;
	const visited = new Set<string>();
	const queue = [...startDirs];
	while (queue.length > 0) {
		const cur = queue.pop()!;
		if (visited.has(cur)) continue;
		visited.add(cur);
		for (const depName of graph.dirDeps.get(cur) || []) {
			const depDir = graph.nameToDir.get(depName);
			if (depDir && !visited.has(depDir)) queue.push(depDir);
		}
	}
	return Array.from(visited).sort();
}

function packageDeclaresFs(rootDir: string, pkgDir: string, graph: WorkspaceGraphCacheEntry | null): boolean {
	if (graph && graph.dirHasFs.has(pkgDir)) return graph.dirHasFs.get(pkgDir)!;
	try {
		const txt = readFileSync(join(rootDir, pkgDir, "package.blood"), "utf8");
		return /^\s*(?:test_)?caps\s*:\s*\[[^\]]*\.Fs\b/m.test(txt);
	} catch {
		return false;
	}
}

export function resolveHashScopePrefixes(
	rootDir: string,
	wsRel: string,
	rawArgs: string[],
	forSubcmd: string,
): string[] | null {
	if (forSubcmd !== "check" && forSubcmd !== "test") return null;
	const hasPackages = existsSync(join(rootDir, "packages"));
	const hasApps = existsSync(join(rootDir, "apps"));
	if (!hasPackages) return null;

	const graph = loadWorkspaceGraph(rootDir);
	let basePrefixes: string[] | null = null;
	let targetDirs: string[] = [];

	if (wsRel !== ".") {
		const parts = wsRel.split("/");
		if (hasApps && parts[0] === "apps" && parts[1]) {
			targetDirs = [`apps/${parts[1]}`];
			basePrefixes = ["packages", `apps/${parts[1]}`];
		} else if (parts[0] === "packages" && parts[1]) {
			targetDirs = [`packages/${parts[1]}`];
			basePrefixes = resolveTransitivePkgDirs(graph, targetDirs) || ["packages"];
		} else {
			return null;
		}
	} else {
		const targets: string[] = [];
		for (let i = 1; i < rawArgs.length; i++) {
			const a = rawArgs[i]!;
			if (CACHE_VALUE_FLAGS.has(a)) {
				i++;
				continue;
			}
			if (a.startsWith("-")) continue;
			targets.push(a.replace(/^(?:\.\/)+/, "").replace(/\/+$/, ""));
		}
		if (targets.length === 0) return null;

		const pkgDirs = new Set<string>();
		const appSet = new Set<string>();
		let sawBroadPackages = false;
		for (const t of targets) {
			if (t === "packages") {
				sawBroadPackages = true;
				continue;
			}
			if (t.startsWith("packages/")) {
				const pkgName = t.split("/")[1];
				const pkgDir = pkgName ? `packages/${pkgName}` : "";
				if (pkgDir && (graph?.dirDeps.has(pkgDir) || existsSync(join(rootDir, pkgDir, "package.blood")))) {
					pkgDirs.add(pkgDir);
					continue;
				}
			}
			if (hasApps && t.startsWith("apps/")) {
				const appName = t.split("/")[1];
				if (appName && existsSync(join(rootDir, "apps", appName))) {
					appSet.add(`apps/${appName}`);
					continue;
				}
			}
			return null;
		}
		if (appSet.size > 0) {
			targetDirs = [...Array.from(appSet).sort(), ...Array.from(pkgDirs).sort()];
			basePrefixes = ["packages", ...Array.from(appSet).sort()];
		} else if (sawBroadPackages) {
			targetDirs = ["packages"];
			basePrefixes = ["packages"];
		} else if (pkgDirs.size > 0) {
			targetDirs = Array.from(pkgDirs).sort();
			basePrefixes = resolveTransitivePkgDirs(graph, targetDirs) || ["packages"];
		} else {
			return null;
		}
	}

	if (forSubcmd !== "test") {
		return collapseScopePrefixes(basePrefixes);
	}

	const clotMatch = readClotTestStepInputs(rootDir, targetDirs);
	if (clotMatch.fullWorkspace) return null;

	const dirsToCheckFs = targetDirs.includes("packages")
		? targetDirs
		: Array.from(new Set([...targetDirs, ...basePrefixes.filter((p) => p !== "packages")]));
	let anyTargetHasFs = false;
	for (const d of dirsToCheckFs) {
		if (d === "packages") continue;
		if (packageDeclaresFs(rootDir, d, graph)) {
			anyTargetHasFs = true;
			const covered = targetDirs.every((t) => clotMatch.coveredTargets.has(t));
			if (!covered) return null;
		}
	}

	const combined = [...basePrefixes, ...clotMatch.inputs];
	if (anyTargetHasFs) {
		for (const fixDir of TOP_LEVEL_FIXTURE_DIRS) {
			if (existsSync(join(rootDir, fixDir))) combined.push(fixDir);
		}
	}
	return collapseScopePrefixes(combined);
}

/**
 * Phase 1 (Fast Path): Computes ONLY the strict content hash (and optional paired `check` hash for workspace-wide `test`)
 * using native `Bun.CryptoHasher("sha256")` + deduplicated scoped traversal.
 */
export function computeContentHashes(
	rootDir: string,
	buildPlan?: BuildPlan,
	opts?: { subcmd?: string; args?: string[]; wsRel?: string; ctx?: RouterContext; env?: Record<string, string | undefined> },
): { contentHash: string | null; pairedCheckHash: string | null } {
	const effSubcmd = opts?.subcmd ?? opts?.ctx?.subcmd ?? process.argv[2] ?? "";
	const effArgs = opts?.args ?? opts?.ctx?.args ?? process.argv.slice(2);
	const effWsRel = opts?.wsRel ?? opts?.ctx?.ws.rel ?? ".";
	const effEnv = opts?.env ?? process.env;
	if (!isCacheableCommand(buildPlan, effArgs, effSubcmd, rootDir, effEnv)) {
		return { contentHash: null, pairedCheckHash: null };
	}

	const scopePrefixes = resolveHashScopePrefixes(rootDir, effWsRel, effArgs, effSubcmd);
	const normArgs = normalizedCacheArgs(buildPlan, effArgs, effSubcmd);
	const envSig =
		effSubcmd === "test"
			? `${effEnv.BLOOD_TEST_VM || ""}|${effEnv.BLOOD_TEST_CC || ""}|${effEnv.BLOOD_TEST_COHORT || ""}|${effEnv.BLOOD_TEST_ALL_REACHING || ""}|${effEnv.BLOOD_TEST_TIMEOUT_MS || ""}`
			: "";
	const hContent = new Bun.CryptoHasher("sha256");
	hContent.update(`v0.0.23|${effSubcmd}|${effWsRel}|${envSig}|${normArgs.join("\0")}\n`);

	const seedCheck = effSubcmd === "test" && normArgs.length === 1 && effWsRel === "." && !scopePrefixes;
	const hCheck = seedCheck ? new Bun.CryptoHasher("sha256") : null;
	if (hCheck) {
		hCheck.update("v0.0.23|check|.||check\n");
	}

	const hashCache = loadFileHashCache(rootDir, opts?.ctx);
	const nowMs = Date.now();
	let cacheDirty = false;
	let contentCount = 0;
	let contentBytes = 0;
	let ok = true;

	const dirsToWalk: Array<{ dir: string; rel: string }> = [];
	const directFilesToHash: Array<{ rel: string; full: string; name: string }> = [];

	if (scopePrefixes) {
		let topEntries;
		try {
			topEntries = readdirSync(rootDir, { withFileTypes: true });
		} catch {
			return { contentHash: null, pairedCheckHash: null };
		}
		topEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const e of topEntries) {
			if (e.isFile()) {
				directFilesToHash.push({ rel: e.name, full: join(rootDir, e.name), name: e.name });
			}
		}
		for (const pref of scopePrefixes) {
			const fullPref = join(rootDir, pref);
			try {
				const st = statSync(fullPref);
				if (st.isDirectory()) {
					dirsToWalk.push({ dir: fullPref, rel: pref });
				} else if (st.isFile() && pref.includes("/")) {
					directFilesToHash.push({ rel: pref, full: fullPref, name: basename(fullPref) });
				}
			} catch {}
		}
	} else {
		dirsToWalk.push({ dir: rootDir, rel: "" });
	}

	const processFile = (rel: string, full: string, name: string) => {
		if (!ok) return;
		if (name === ".env" || name.startsWith(".env.") || name.endsWith(".key") || name.endsWith(".pem")) return;
		if (!rel.includes("/") && ROOT_DOC_IGNORE.has(name)) return;
		const isCheckFile = name.endsWith(".blood") || name === "package.lock" || name === "blood-toolchain.toml";
		const isRelevant = effSubcmd === "check" ? isCheckFile : isCheckFile || TEXT_ASSET_EXTS.has(fileExt(name));
		if (!isRelevant) return;
		let st;
		try {
			st = statSync(full);
		} catch {
			ok = false;
			return;
		}
		contentCount++;
		contentBytes += st.size;
		if (contentCount > 2500 || contentBytes > 32 * 1024 * 1024 || st.size > 4 * 1024 * 1024) {
			ok = false;
			return;
		}
		const mtimeFloor = Math.floor(st.mtimeMs);
		const prev = hashCache[rel];
		let sha: string;
		if (
			prev &&
			prev.ino === st.ino &&
			prev.size === st.size &&
			prev.mtimeMs === mtimeFloor &&
			nowMs - st.mtimeMs >= 1000
		) {
			sha = prev.sha;
		} else {
			try {
				sha = sha256Hex(readFileSync(full));
				hashCache[rel] = { ino: st.ino, size: st.size, mtimeMs: mtimeFloor, sha };
				cacheDirty = true;
			} catch {
				ok = false;
				return;
			}
		}
		hContent.update(rel);
		hContent.update("\0");
		hContent.update(sha);
		hContent.update("\0");
		if (hCheck && isCheckFile) {
			hCheck.update(rel);
			hCheck.update("\0");
			hCheck.update(sha);
			hCheck.update("\0");
		}
	};

	for (const rf of directFilesToHash) processFile(rf.rel, rf.full, rf.name);

	const stack = dirsToWalk.reverse();
	while (stack.length > 0 && ok) {
		const { dir, rel: dirRel } = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			ok = false;
			break;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const e of entries) {
			if (SKIP_DIRS.has(e.name)) continue;
			const full = join(dir, e.name);
			const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
			if (e.isDirectory()) {
				stack.push({ dir: full, rel });
			} else if (e.isFile()) {
				processFile(rel, full, e.name);
			}
		}
	}

	if (cacheDirty) saveFileHashCache(rootDir, hashCache, opts?.ctx);
	if (!ok) return { contentHash: null, pairedCheckHash: null };
	return {
		contentHash: hContent.digest("hex").slice(0, 32),
		pairedCheckHash: hCheck ? hCheck.digest("hex").slice(0, 32) : null,
	};
}
