// Worktree GC — reap orphaned task-isolation sandboxes.
//
// Subagents spawned with `isolated: true` get a sandbox under the agent-managed
// worktree dir (default `~/.omp/wt`). OMP removes a sandbox when the owning
// session releases it, but a session that is killed (crash, closed terminal,
// OOM, `kill -9`) leaves its sandboxes on disk forever — nothing sweeps them,
// so they pile up across days.
//
// `omp worktree list --json` is the harness's own orphan check (it inspects
// `.omp-isolation-owner.json`, pid + start token). We remove only entries it
// marks orphaned with a disposable kind (`task-isolation` or `empty`), by path:
// `omp worktree clear` has no path or kind filter and would also delete strays
// and pr-checkout worktrees with unpushed work. An `empty` orphan is removed
// non-recursively so a directory that gained contents after listing survives.
//
// We sweep at session start (mops up after sessions that already died) and,
// throttled, on each turn (so a long-lived session also reaps siblings that die
// while it runs). No timers: nothing to leak across session switches.
//
// Env:
//   WORKTREE_GC_DISABLED=1        disable entirely (e.g. to debug)
//   WORKTREE_GC_INTERVAL_MS=60000 minimum gap between turn-driven sweeps
//                                 (default 60 min; 0 sweeps every turn)

import { rm, rmdir } from "node:fs/promises"
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent"

const DEFAULT_INTERVAL_MS = 60 * 60_000
const OMP_TIMEOUT_MS = 20_000

type DisposableOrphan = { path: string; kind: "task-isolation" | "empty" }

/** Returns the orphaned entries in `omp worktree list --json` that a sweep may delete. */
function disposableOrphans(json: string): DisposableOrphan[] {
	const entries: unknown = JSON.parse(json)
	if (!Array.isArray(entries)) throw new Error("`omp worktree list --json` did not return an array")
	const orphans: DisposableOrphan[] = []
	for (const entry of entries as unknown[]) {
		if (entry === null || typeof entry !== "object") continue
		if (!("orphanReason" in entry) || !entry.orphanReason) continue
		if (!("kind" in entry) || (entry.kind !== "task-isolation" && entry.kind !== "empty")) continue
		if (!("path" in entry) || typeof entry.path !== "string" || entry.path.length === 0) continue
		orphans.push({ path: entry.path, kind: entry.kind })
	}
	return orphans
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
			const orphans = disposableOrphans(list.stdout)
			if (orphans.length === 0) return

			let removed = 0
			for (const orphan of orphans) {
				try {
					if (orphan.kind === "empty") await rmdir(orphan.path)
					else await rm(orphan.path, { recursive: true })
					removed++
				} catch (err) {
					console.warn(`[worktree-gc] failed to remove ${orphan.path}`, err)
				}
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
