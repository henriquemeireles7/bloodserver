/**
 * Shared configuration, environment forwarding, and fleet node discovery for blood-route.ts.
 * Parameterized via environment variables and ~/.config/bloodserver/fleet.json (zero hardcoded host IPs or user paths).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

export const HOME = homedir();
export const SCRIPT_DIR = import.meta.dir;
export const REAL_BLOOD = process.env.BLOOD_REAL_BIN || join(HOME, ".blood/default/blood");
export const CONFIG_DIR = process.env.BLOODSERVER_CONFIG_DIR || join(HOME, ".config/bloodserver");
export const STATE_DIR = process.env.BLOODSERVER_STATE_DIR || join(HOME, ".local/state/bloodserver");
export const VERDICT_DIR = join(STATE_DIR, "verdicts");
export const BUILD_CACHE_DIR = join(STATE_DIR, "build-cache");
export const HASH_CACHE_DIR = join(STATE_DIR, "hash-cache");
export const MANIFEST_DIR = join(STATE_DIR, "slot-manifests");
export const RUNS_LOG = join(STATE_DIR, "runs.jsonl");
export const SSH_CM_DIR = join(HOME, ".ssh/cm");
export const PKGS_DIR = process.env.BLOOD_PACKAGE_CACHE || join(HOME, ".cache/blood/v1/pkgs");
export const PKGS_STAMP = join(STATE_DIR, "cloud-pkgs.sig");
export const PRUNE_STAMP = join(STATE_DIR, "last-prune.ms");
export const LOCAL_GATE_BIN = process.env.BLOODSERVER_LOCAL_GATE || join(SCRIPT_DIR, "local-gate.sh");
export const AUTO_CLEAN_BIN = process.env.BLOODSERVER_AUTO_CLEAN || join(SCRIPT_DIR, "auto-clean.sh");

export const CLOUD_SLOTS = Number(process.env.BLOODSERVER_CLOUD_SLOTS) || 8;
export const REPO_WARM_SLOTS = Number(process.env.BLOODSERVER_REPO_WARM_SLOTS) || 4;
export const CLOUD_WORK_ROOT = process.env.BLOODSERVER_CLOUD_WORK_ROOT || "/srv/ci/blood-work";
export const CLOUD_PKGS_REMOTE_DIR = process.env.BLOODSERVER_CLOUD_PKGS_DIR || ".cache/blood/v1/pkgs";
export const CLOUD_REMOTE_PATH_PREFIX = process.env.BLOODSERVER_CLOUD_BIN_DIR || "$HOME/.local/bin:$HOME/.blood/bin";

export const HEAVY_SHARD_REPOS = new Set(
	(process.env.BLOODSERVER_HEAVY_SHARD_REPOS || "getzeny,bloodkit")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean),
);
export const HEAVY_TEST_REPOS = new Set(
	(process.env.BLOODSERVER_HEAVY_TEST_REPOS || "hollyblood,bloodserver")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean),
);
export const SKIP_DIRS = new Set([".git", ".blood", "build", "target", "node_modules", ".cache", "dist"]);
export const TOP_LEVEL_FIXTURE_DIRS = ["registry", "fixtures", "testdata", "examples", "templates"] as const;

export const MAC_TAR_MAX_BYTES = 24 * 1024 * 1024;
export const MAC_TAR_MAX_BUFFER = 32 << 20;
export const MAC_TEST_TIMEOUT_MS = 180_000;
export const BACKOFF_RETRY_BUDGET_MS = 45_000;
export const MAC_TEST_TAR_EXCLUDES = [
	".git",
	".blood",
	"build",
	"target",
	"node_modules",
	".cache",
	"dist",
	".env",
	".env.*",
	"*.key",
	"*.pem",
	"*.sqlite*",
	"*.db",
	"*.db-wal",
	"*.db-shm",
	"*.mp4",
	"*.mov",
	"*.mkv",
	"*.wav",
	"*.zip",
	"*.tar*",
];

export const CACHE_VALUE_FLAGS = new Set([
	"-k", "--tag", "--skip-tag", "--timeout", "--engine", "--db", "--slot", "--store-branch",
	"--color", "--format", "--seed", "--seeds", "--fuzz", "--replay", "--trials",
	"--shrink-probes", "--slowest", "-o", "--out", "--output", "--emit", "--opt", "--lto",
	"--pgo", "--target", "--emit-header", "--rt-prefix", "--state-type",
]);

export const TEXT_ASSET_EXTS = new Set([
	".blood", ".json", ".toml", ".yaml", ".yml", ".html", ".htm", ".css", ".js", ".mjs", ".cjs",
	".ts", ".sql", ".md", ".txt", ".sh", ".svg", ".csv", ".tmpl", ".xml", ".lock", ".ini", ".cfg",
]);

export const NON_CACHEABLE_TEST_FLAGS = new Set([
	"--fuzz", "--seed", "--seeds", "--replay", "--trace", "--update", "--list", "--last", "--failed",
	"--self-profile", "--self-profile-json", "--self-profile-trace", "--slowest",
]);

/**
 * Explicit Blood compiler/test environment variables forwarded to BOTH Cloud and Mac workers.
 * Validated for safe ASCII values before shell/JSON forwarding.
 */
export const FORWARDED_BLOOD_ENV_KEYS = [
	"BLOOD_NO_VERDICT_CACHE",
	"BLOOD_TEST_VM",
	"BLOOD_TEST_CC",
	"BLOOD_TEST_COHORT",
	"BLOOD_TEST_ALL_REACHING",
	"BLOOD_TEST_TIMEOUT_MS",
	"BLOOD_TEST_PROFILE",
] as const;

export type BuildPlan = {
	localOut: string;
	rewrittenArgs: string[];
};

export type FileHashCacheEntry = { ino: number; size: number; mtimeMs: number; sha: string };

export type SyncSnapshot = {
	treeFp: string | null;
	manifest: Record<string, string> | null;
	sizes: Record<string, number> | null;
};

export type CloudExecResult = {
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
};

export type CloudRecoveryOutcome = {
	run: CloudExecResult;
	activeSshArgs: string[];
	activeSshStr: string;
	syncSkipped: boolean;
	inlineTarBuf: Buffer | null;
	syncMode: string;
	syncMsAdded: number;
	transportRetried: boolean;
	slotHealed: boolean;
	fatalReason: string | null;
};

export type MacNodeSpec = {
	id: string;
	sock: string;
	state: string;
};

export type MacNodeCandidate = MacNodeSpec & {
	parsed: Record<string, unknown>;
};

export type FleetNodeEntry = {
	id?: string;
	role?: string;
	host?: string;
	ssh_key?: string;
	transport?: string;
	arch?: string;
	work_root?: string;
	off?: boolean;
};

export type RouterContext = {
	args: string[];
	subcmd: string;
	cwd: string;
	startMs: number;
	ws: { root: string; rel: string };
	repoKey: string;
	wsHash: string;
};

export function sha256Hex(input: string | Uint8Array): string {
	const h = new Bun.CryptoHasher("sha256");
	h.update(input);
	return h.digest("hex");
}

export function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function ensureStateDirs() {
	mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
	mkdirSync(VERDICT_DIR, { recursive: true, mode: 0o700 });
	mkdirSync(BUILD_CACHE_DIR, { recursive: true, mode: 0o700 });
	mkdirSync(HASH_CACHE_DIR, { recursive: true, mode: 0o700 });
	mkdirSync(MANIFEST_DIR, { recursive: true, mode: 0o700 });
	mkdirSync(SSH_CM_DIR, { recursive: true, mode: 0o700 });
}

export function findWorkspaceRoot(dir: string): { root: string; rel: string } {
	let cur = dir;
	for (let i = 0; i < 6; i++) {
		if (existsSync(join(cur, "workspace.blood"))) {
			return { root: cur, rel: relative(cur, dir) || "." };
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return { root: dir, rel: "." };
}

export function resolveRepoKey(rootDir: string): string {
	try {
		const dotGit = join(rootDir, ".git");
		if (existsSync(dotGit)) {
			const st = statSync(dotGit);
			if (st.isFile()) {
				const txt = readFileSync(dotGit, "utf8");
				const m = /gitdir:\s*(.+)/.exec(txt);
				if (m) {
					const gd = resolve(rootDir, m[1]!.trim());
					const idx = gd.indexOf("/.git/");
					if (idx > 0) {
						const repoName = basename(gd.slice(0, idx));
						if (repoName) return repoName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40);
					}
				}
			}
		}
	} catch {}
	const base = basename(rootDir).replace(/[^A-Za-z0-9._-]/g, "_");
	return (base || "repo").slice(0, 40);
}

export function createRouterContext(
	rawArgs: string[] = process.argv.slice(2),
	cwd: string = process.cwd(),
): RouterContext {
	const ws = findWorkspaceRoot(cwd);
	return {
		args: rawArgs,
		subcmd: rawArgs[0] || "",
		cwd,
		startMs: performance.now(),
		ws,
		repoKey: resolveRepoKey(ws.root),
		wsHash: sha256Hex(ws.root).slice(0, 10),
	};
}

export function logRun(ctx: RouterContext, node: string, exit: number, reason: string, extra?: Record<string, unknown>) {
	try {
		const row = {
			at: new Date().toISOString(),
			node,
			subcmd: ctx.subcmd,
			repo: ctx.repoKey,
			project: basename(ctx.cwd),
			exit,
			ms: Math.round(performance.now() - ctx.startMs),
			reason,
			...(extra || {}),
		};
		appendFileSync(RUNS_LOG, JSON.stringify(row) + "\n", { mode: 0o600 });
	} catch {}
}

/**
 * Collects explicit Blood test/compiler opt-out and tuning flags from `env` so both
 * Cloud VPS (`export ...`) and Mac bridge workers (`payload.env`) honor them faithfully.
 */
export function collectForwardedBloodEnv(
	env: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of FORWARDED_BLOOD_ENV_KEYS) {
		const raw = env[key];
		if (typeof raw !== "string") continue;
		const val = raw.trim();
		if (!val || val.includes("\0") || val.includes("\n") || val.includes("\r")) continue;
		if (key === "BLOOD_NO_VERDICT_CACHE" && val !== "1") continue;
		out[key] = val;
	}
	return out;
}

export function getCloudConfig(
	configDir: string = CONFIG_DIR,
	env: Record<string, string | undefined> = process.env,
): { host: string; key: string; workRoot: string } {
	let host = (env.BLOODSERVER_CLOUD_HOST || "").trim();
	let key = (env.BLOODSERVER_CLOUD_KEY || "").trim();
	const workRoot = (env.BLOODSERVER_CLOUD_WORK_ROOT || CLOUD_WORK_ROOT).trim() || CLOUD_WORK_ROOT;

	const configPaths = [join(configDir, "fleet.json")];
	if (env.BLOODSERVER_BOX_JSON) configPaths.push(env.BLOODSERVER_BOX_JSON);

	for (const p of configPaths) {
		try {
			if (!existsSync(p)) continue;
			const j = JSON.parse(readFileSync(p, "utf8")) as {
				host?: string;
				ssh_key?: string;
				off?: boolean;
				nodes?: FleetNodeEntry[];
			};
			if (!host && j.host && !j.off) host = String(j.host);
			if (!key && j.ssh_key) key = String(j.ssh_key);
			if (Array.isArray(j.nodes)) {
				const n = j.nodes.find((x) => !x.off && (x.id === "cloud-vps" || Boolean(x.host)) && x.host);
				if (n) {
					if (!host && n.host) host = String(n.host);
					if (!key && n.ssh_key) key = String(n.ssh_key);
				}
			}
		} catch {}
	}
	if (!key) key = join(HOME, ".ssh/test-runner-ed25519");
	return { host, key, workRoot };
}

/**
 * Discovers socket-bridged Mac worker nodes from BLOODSERVER_MAC_NODES, fleet.json,
 * and live *.sock + *.state.json pairs in STATE_DIR (zero hardcoded machine names).
 */
export function discoverMacNodes(
	configDir: string = CONFIG_DIR,
	stateDir: string = STATE_DIR,
	env: Record<string, string | undefined> = process.env,
): MacNodeSpec[] {
	const ids = new Set<string>();
	const safeId = /^[A-Za-z0-9._-]{1,64}$/;

	if (env.BLOODSERVER_MAC_NODES) {
		for (const raw of env.BLOODSERVER_MAC_NODES.split(",")) {
			const id = raw.trim();
			if (safeId.test(id)) ids.add(id);
		}
	}

	try {
		const fleetPath = join(configDir, "fleet.json");
		if (existsSync(fleetPath)) {
			const j = JSON.parse(readFileSync(fleetPath, "utf8")) as { nodes?: FleetNodeEntry[] };
			if (Array.isArray(j.nodes)) {
				for (const n of j.nodes) {
					if (!n?.id || !safeId.test(n.id) || n.off) continue;
					const transport = String(n.transport || "");
					const arch = String(n.arch || "");
					if (transport.startsWith("blood-bridge") || transport === "factory-compute-sock" || arch.includes("darwin")) {
						ids.add(n.id);
					}
				}
			}
		}
	} catch {}

	try {
		if (existsSync(stateDir)) {
			for (const name of readdirSync(stateDir)) {
				if (!name.endsWith(".sock")) continue;
				const id = name.slice(0, -".sock".length);
				if (safeId.test(id) && existsSync(join(stateDir, `${id}.state.json`))) {
					ids.add(id);
				}
			}
		}
	} catch {}

	return Array.from(ids)
		.sort()
		.map((id) => ({
			id,
			sock: join(stateDir, `${id}.sock`),
			state: join(stateDir, `${id}.state.json`),
		}));
}
