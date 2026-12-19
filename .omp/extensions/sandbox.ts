// Sandbox environment: tell the agent where it runs and support /sandbox-restart.
//
// omp-sandbox exports OMP_SANDBOX, OMP_SANDBOX_WRITABLE and
// OMP_SANDBOX_RESTART_FILE into omp's environment. The extension turns that
// contract into a prompt block and a command; it does not enforce the sandbox.
// Restart requests go through a file because the extension cannot re-exec the
// wrapper itself; the wrapper validates the session path and approves new
// writable roots on the host.

import { writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent"

function describeSandbox(mode: string): string | undefined {
	switch (mode) {
		case "bwrap":
			return "You run inside the bubblewrap (bwrap) sandbox on the Linux desktop."
		case "landlock":
			return "You run inside the Landlock sandbox in the Coder devcontainer."
		case "seatbelt":
			return "You run inside the Seatbelt sandbox on macOS."
		default:
			return undefined
	}
}

const sandboxEnv = process.env.OMP_SANDBOX ?? ""
const sandboxDescription = describeSandbox(sandboxEnv)

const writableRoots = (process.env.OMP_SANDBOX_WRITABLE ?? "")
	.split(":")
	.map(entry => entry.trim())
	.filter(entry => entry.length > 0)
	.map(entry => resolve(entry))

const promptBlock = sandboxDescription
	? [
			"## Sandbox environment",
			"",
			sandboxDescription,
			`You can write only inside these roots: ${writableRoots.length > 0 ? writableRoots.join(", ") : "(none)"}`,
			"Everything else is read-only, including the rest of ~/Projects and the .git/config and hooks of any repository.",
			"`git push -u` cannot record the upstream branch because git cannot write config; `push.autoSetupRemote` covers it.",
			"Git and forges use your own identities (a GitHub token over HTTPS, a Forgejo ssh key), not the user's keys or SSH agent.",
			"If a write outside the writable roots fails with EROFS or a permission error, do not work around it. Ask the user to run `/add-dir <path>` and then `/sandbox-restart`.",
			"Put worktrees under `~/.omp/wt/<repo>/<branch>`.",
			"This sandbox applies to subagents too.",
		].join("\n")
	: process.env.AGENT_POD === "true"
		? "## Environment\n\nYou run in a throwaway Kelos agent pod, unattended and without an OS sandbox. You may write anywhere in this pod's filesystem."
		: undefined

function isUnderWritableRoot(path: string): boolean {
	return writableRoots.some(root => root === "/" || path === root || path.startsWith(`${root}/`))
}

// Paths are shared across sessions in this process, including subagents, so a
// path warns once for the whole process.
const notifiedReadOnly = new Set<string>()

function notifyReadOnlyRoots(ctx: ExtensionContext): void {
	if (!sandboxDescription) return
	if (ctx.agent.kind !== "main") return
	const roots = ctx.sessionManager.getHeader()?.additionalDirectories ?? []
	for (const raw of roots) {
		if (!raw) continue
		const root = resolve(raw)
		if (isUnderWritableRoot(root)) continue
		if (notifiedReadOnly.has(root)) continue
		notifiedReadOnly.add(root)
		ctx.ui.notify(
			`${raw} is read-only in the sandbox; run /sandbox-restart to make it writable (you approve it in the terminal, then this session resumes)`,
			"warning",
		)
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => notifyReadOnlyRoots(ctx))

	pi.on("before_agent_start", (event, ctx) => {
		notifyReadOnlyRoots(ctx)
		if (!promptBlock) return
		const systemPrompt = event.systemPrompt ?? []
		if (systemPrompt.some(part => part.includes(promptBlock))) return
		return { systemPrompt: [...systemPrompt, promptBlock] }
	})

	const restartFile = process.env.OMP_SANDBOX_RESTART_FILE
	if (sandboxEnv && restartFile) {
		pi.registerCommand("sandbox-restart", {
			description: "Restart this session so newly approved paths become writable",
			handler: async (_args, ctx) => {
				if (!ctx.isIdle()) {
					ctx.ui.notify("/sandbox-restart is unavailable while a turn is running", "warning")
					return
				}
				const sessionFile = ctx.sessionManager.getSessionFile()
				if (!sessionFile) {
					ctx.ui.notify("/sandbox-restart needs a saved session (unavailable with --no-session)", "warning")
					return
				}
				try {
					await writeFile(restartFile, `${sessionFile}\n`, "utf8")
				} catch (err) {
					ctx.ui.notify(`/sandbox-restart failed: ${err instanceof Error ? err.message : String(err)}`, "error")
					return
				}
				ctx.ui.notify("Restarting the session to apply sandbox changes", "info")
				await ctx.shutdown()
			},
		})
	}
}
