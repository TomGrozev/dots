import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent"
import worktreeGc from "../extensions/worktree-gc"

let root: string | undefined

afterEach(async () => {
	if (root !== undefined) await rm(root, { recursive: true, force: true })
	root = undefined
})

test("removes disposable orphans without touching a stray orphan", async () => {
	root = await mkdtemp(join(tmpdir(), "worktree-gc-"))
	const stray = join(root, "stray")
	const empty = join(root, "empty")
	const isolation = join(root, "isolation")
	const live = join(root, "live")
	await mkdir(stray)
	await mkdir(empty)
	await mkdir(join(isolation, "nested"), { recursive: true })
	await writeFile(join(isolation, "nested", "file.txt"), "keep")
	await mkdir(live)

	const notifications: { message: string; level: string }[] = []
	let handler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined
	const pi = {
		on(event: string, fn: (event: unknown, ctx: unknown) => Promise<void>) {
			if (event === "session_start") handler = fn
		},
		async exec(_command: string, args: string[]) {
			if (args[0] === "worktree" && args[1] === "clear") {
				throw new Error("worktree-gc must not invoke the global clear command")
			}
			return {
				code: 0,
				stdout: JSON.stringify([
					{ path: stray, kind: "stray", orphanReason: "no recognizable worktree contents" },
					{ path: empty, kind: "empty", orphanReason: "empty directory" },
					{ path: isolation, kind: "task-isolation", orphanReason: "owner process is gone" },
					{ path: live, kind: "task-isolation" },
				]),
				stderr: "",
			}
		},
	} as unknown as ExtensionAPI

	const swept = Promise.withResolvers<void>()
	const ctx = {
		agent: { kind: "main" },
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level })
				swept.resolve()
			},
		},
	}

	worktreeGc(pi)
	if (handler === undefined) throw new Error("session_start handler was not registered")
	await handler({}, ctx)
	await swept.promise

	expect(existsSync(empty)).toBe(false)
	expect(existsSync(isolation)).toBe(false)
	expect(existsSync(stray)).toBe(true)
	expect(existsSync(live)).toBe(true)
	expect(notifications.filter(n => n.level === "warning")).toEqual([])
	expect(notifications.some(n => n.message.includes("cleanup skipped"))).toBe(false)
})
