/**
 * Warm slot locking, sticky slot assignment, manifest persistence, and inline-tar delta computation.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_DIR, REPO_WARM_SLOTS, type RouterContext, STATE_DIR } from "./blood-route-common.ts";

export function countActiveSlots(prefix: string, count: number): number {
	let active = 0;
	for (let i = 0; i < count; i++) {
		const pidFile = `/tmp/${prefix}-${i}.lockdir/pid`;
		try {
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (pid > 0 && existsSync(`/proc/${pid}`)) active++;
		} catch {}
	}
	return active;
}

export function getStickyRepoSlot(ctx: RouterContext): number {
	const p = join(STATE_DIR, `sticky-${ctx.repoKey}-${ctx.wsHash}.slot`);
	try {
		const n = Number(readFileSync(p, "utf8").trim());
		if (Number.isInteger(n) && n >= 0 && n < REPO_WARM_SLOTS) return n;
	} catch {}
	let h = 0;
	const seed = `${ctx.repoKey}:${ctx.wsHash}`;
	for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
	return h % REPO_WARM_SLOTS;
}

export function saveStickyRepoSlot(ctx: RouterContext, slot: number) {
	try {
		writeFileSync(join(STATE_DIR, `sticky-${ctx.repoKey}-${ctx.wsHash}.slot`), `${slot}\n`, { mode: 0o600 });
	} catch {}
}

export function findMatchingFpSlot(repoKey: string, fp: string | null): number | null {
	if (!fp) return null;
	for (let i = 0; i < REPO_WARM_SLOTS; i++) {
		try {
			const f = join(STATE_DIR, `slot-fp-${repoKey}-${i}.txt`);
			if (existsSync(f) && readFileSync(f, "utf8").trim() === fp) return i;
		} catch {}
	}
	return null;
}

export function tryAcquireSlotOrder(prefix: string, order: number[]): number | null {
	for (const i of order) {
		const lockDir = `/tmp/${prefix}-${i}.lockdir`;
		const pidFile = join(lockDir, "pid");
		try {
			mkdirSync(lockDir, { mode: 0o700 });
			writeFileSync(pidFile, `${process.pid}\n`);
			return i;
		} catch {
			try {
				const pid = Number(readFileSync(pidFile, "utf8").trim());
				if (!pid || !existsSync(`/proc/${pid}`)) {
					rmSync(lockDir, { recursive: true, force: true });
					mkdirSync(lockDir, { mode: 0o700 });
					writeFileSync(pidFile, `${process.pid}\n`);
					return i;
				}
			} catch {
				try {
					if (Date.now() - statSync(lockDir).mtimeMs > 10_000) {
						rmSync(lockDir, { recursive: true, force: true });
					}
				} catch {}
			}
		}
	}
	return null;
}

export function warmSlotOrder(count: number, fpMatch: number | null, preferred: number): number[] {
	const order: number[] = [];
	if (fpMatch !== null && fpMatch >= 0 && fpMatch < count) order.push(fpMatch);
	if (!order.includes(preferred)) order.push(preferred);
	for (let step = 0; step < count; step++) {
		const s = (preferred + step) % count;
		if (!order.includes(s)) order.push(s);
	}
	return order;
}

export async function acquireSlotWithWait(
	prefix: string,
	count: number,
	fpMatch: number | null,
	preferred: number,
	maxWaitMs: number,
	cancelled?: () => boolean,
): Promise<number | null> {
	const order = warmSlotOrder(count, fpMatch, preferred);
	const deadline = performance.now() + maxWaitMs;
	let delay = 120;
	while (true) {
		if (cancelled?.()) return null;
		const s = tryAcquireSlotOrder(prefix, order);
		if (s !== null) return s;
		const remaining = deadline - performance.now();
		if (remaining <= 0) return null;
		await Bun.sleep(Math.min(remaining, delay + Math.random() * 80));
		delay = Math.min(640, delay * 2);
	}
}

export function releaseSlot(prefix: string, slot: number) {
	try {
		const lockDir = `/tmp/${prefix}-${slot}.lockdir`;
		const pidFile = join(lockDir, "pid");
		if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
			rmSync(lockDir, { recursive: true, force: true });
		}
	} catch {}
}

export function loadSlotManifest(repoKey: string, slot: number): Record<string, string> | null {
	const p = join(MANIFEST_DIR, `${repoKey}-${slot}.json`);
	try {
		if (!existsSync(p)) return null;
		const j = JSON.parse(readFileSync(p, "utf8"));
		if (j && typeof j === "object") return j as Record<string, string>;
	} catch {}
	return null;
}

export function saveSlotManifest(repoKey: string, slot: number, manifest: Record<string, string> | null) {
	if (!manifest) return;
	const p = join(MANIFEST_DIR, `${repoKey}-${slot}.json`);
	try {
		const tmp = `${p}.${process.pid}`;
		writeFileSync(tmp, JSON.stringify(manifest), { mode: 0o600 });
		renameSync(tmp, p);
	} catch {}
}

export function clearSlotState(repoKey: string, slot: number) {
	try { rmSync(join(STATE_DIR, `slot-fp-${repoKey}-${slot}.txt`), { force: true }); } catch {}
	try { rmSync(join(MANIFEST_DIR, `${repoKey}-${slot}.json`), { force: true }); } catch {}
}

export function computeDeltaFiles(
	prev: Record<string, string> | null,
	cur: Record<string, string> | null,
	sizes: Record<string, number> | null,
): string[] | null {
	if (!prev || !cur || !sizes) return null;
	for (const k of Object.keys(prev)) {
		if (!(k in cur)) return null;
	}
	const changed: string[] = [];
	let totalBytes = 0;
	for (const [k, sig] of Object.entries(cur)) {
		if (prev[k] !== sig) {
			if (k.startsWith("-") || k.includes("\n") || k.includes("\0")) return null;
			changed.push(k);
			totalBytes += sizes[k] || 0;
			if (changed.length > 30 || totalBytes > 512 * 1024) return null;
		}
	}
	return changed.length > 0 ? changed : null;
}
