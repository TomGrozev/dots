// Worktree GC — reap orphaned task-isolation sandboxes.
//
// Subagents spawned with `isolated: true` get a sandbox under the agent-managed
// worktree dir (default `~/.omp/wt`). OMP removes a sandbox when the owning
// session releases it, but a session that is killed (crash, closed terminal,
// OOM, `kill -9`) leaves its sandboxes on disk forever — nothing sweeps them,
// so they pile up across days.
//
// `omp worktree clear` is the harness's own reaper, so we delegate to it rather
// than reimplementing the ownership check (`.omp-isolation-owner.json`, pid +
// start token). It also removes every other entry it calls orphaned: a plain
// `git clone`, or a worktree whose parent repo moved, with any unpushed work.
// It takes no path or kind filter, so we list first and skip the whole sweep
// while such an entry exists. `--all` would remove live worktrees too, so we
// never pass it.
//
// ponytail: an entry created between the list and the clear is still removed.
// Closing that gap needs a kind filter on `omp worktree clear`.
//
// We sweep at session start (mops up after sessions that already died) and,
// throttled, on each turn (so a long-lived session also reaps siblings that die
// while it runs). No timers: nothing to leak across session switches.
//
// Env:
//   WORKTREE_GC_DISABLED=1        disable entirely (e.g. to debug)
//   WORKTREE_GC_INTERVAL_MS=60000 minimum gap between turn-driven sweeps
//                                 (default 60 min; 0 sweeps every turn)

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent"

const DEFAULT_INTERVAL_MS = 60 * 60_000
const OMP_TIMEOUT_MS = 20_000
const DISPOSABLE_KINDS = new Set<unknown>(["task-isolation", "empty"])

/** Splits the orphans in `omp worktree list --json` by whether a sweep may delete them. */
function sortOrphans(json: string): { disposable: number; keep: string[] } {
	const entries: unknown = JSON.parse(json)
	if (!Array.isArray(entries)) throw new Error("`omp worktree list --json` did not return an array")
	let disposable = 0
	const keep: string[] = []
	for (const entry of entries as unknown[]) {
		if (entry === null || typeof entry !== "object" || !("orphanReason" in entry) || !entry.orphanReason) continue
		if ("kind" in entry && DISPOSABLE_KINDS.has(entry.kind)) disposable++
		else keep.push("path" in entry ? String(entry.path) : "an unnamed entry")
	}
	return { disposable, keep }
}

export default function (pi: ExtensionAPI) {
	if (process.env.WORKTREE_GC_DISABLED === "1") return

	let running = false
	let lastSweep = 0

	async function sweep(ctx: ExtensionContext): Promise<void> {
		// Sweeping is process-wide, so a subagent must not trigger it.
		if (ctx.agent.kind !== "main") return
		if (running) return
		running = true
		lastSweep = Date.now()
		try {
			const list = await pi.exec("omp", ["worktree", "list", "--json"], { timeout: OMP_TIMEOUT_MS })
			if (list.code !== 0) {
				console.warn(`[worktree-gc] list exited ${list.code}: ${(list.stderr ?? "").trim()}`)
				return
			}
			const { disposable, keep } = sortOrphans(list.stdout)
			if (keep.length > 0) {
				ctx.ui.notify(
					`worktree-gc: cleanup skipped, because it would also delete ${keep.join(", ")}. Move or delete it to resume cleanup.`,
					"warning",
				)
				return
			}
			if (disposable === 0) return

			const res = await pi.exec("omp", ["worktree", "clear", "--json"], { timeout: OMP_TIMEOUT_MS })
			if (res.code !== 0) {
				console.warn(`[worktree-gc] clear exited ${res.code}: ${(res.stderr ?? "").trim()}`)
				return
			}
			// `omp worktree clear --json` emits `{ removed, failed, results }`; a
			// malformed payload reaps nothing and is not worth a notification.
			let removed = 0
			try {
				const parsed: unknown = JSON.parse(res.stdout)
				if (parsed !== null && typeof parsed === "object" && "removed" in parsed && typeof parsed.removed === "number") {
					removed = parsed.removed
				}
			} catch {
				removed = 0
			}
			if (removed > 0) ctx.ui.notify(`worktree-gc: removed ${removed} orphaned sandbox(es)`, "info")
		} catch (err) {
			// Fail open: never let a failed sweep disturb the session.
			console.warn("[worktree-gc] sweep failed", err)
		} finally {
			running = false
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		void sweep(ctx)
	})

	pi.on("turn_start", async (_event, ctx) => {
		const configured = Number(process.env.WORKTREE_GC_INTERVAL_MS)
		const interval = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_INTERVAL_MS
		if (Date.now() - lastSweep < interval) return
		void sweep(ctx)
	})
}
