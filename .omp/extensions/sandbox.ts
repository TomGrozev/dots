// Sandbox environment: tell the agent where it runs and support /sandbox-restart.
//
// omp-sandbox exports OMP_SANDBOX, OMP_SANDBOX_WRITABLE and
// OMP_SANDBOX_RESTART_FILE into omp's environment. The extension turns that
// contract into a prompt block, a command, and a tool_call gate that blocks
// file-tool writes outside the writable roots before the OS returns EROFS. The
// sandbox itself is still enforced by the wrapper.
// Restart requests go through a file because the extension cannot re-exec the
// wrapper itself; the wrapper validates the session path and approves new
// writable roots on the host.

import { writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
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
			"File tools block writes outside the writable roots before they run, and shell writes there fail with EROFS or a permission error. Do not work around either. Ask the user to run `/add-dir <dir>` and then `/sandbox-restart`; they approve it in the terminal and the session resumes.",
			"Put worktrees under the configured worktree directory (default `~/.omp/wt/<repo>/<branch>`).",
			"This sandbox applies to subagents too.",
		].join("\n")
	: process.env.AGENT_POD === "true"
		? "## Environment\n\nYou run in a throwaway Kelos agent pod, unattended and without an OS sandbox. You may write anywhere in this pod's filesystem."
		: undefined

function isUnderWritableRoot(path: string): boolean {
	return writableRoots.some(root => root === "/" || path === root || path.startsWith(`${root}/`))
}

const INTERNAL_URL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//

function asText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function addPath(out: string[], value: unknown): void {
	if (Array.isArray(value)) {
		for (const entry of value) addPath(out, entry)
		return
	}
	const text = asText(value)
	if (text !== undefined) out.push(text)
}

function stripQuotes(value: string): string {
	if (value.length >= 2) {
		const first = value[0]
		if ((first === '"' || first === "'") && value[value.length - 1] === first) return value.slice(1, -1)
	}
	return value
}

function hashlineHeaderPath(line: string): string | undefined {
	let body: string
	if (line.startsWith("[") && line.endsWith("]")) {
		body = line.slice(1, -1).trim()
	} else {
		const trimmed = line.trimStart()
		if (!trimmed.startsWith("¶")) return undefined
		let index = 0
		while (trimmed[index] === "¶") index++
		body = trimmed.slice(index).trim()
	}
	const hashStart = /#[0-9a-fA-F]{4}$/.exec(body)?.index
	if (hashStart !== undefined) body = body.slice(0, hashStart)
	return asText(stripQuotes(body))
}

// The tool events expose edit targets only through derived `path`/`paths` for
// hashline headers, and edit payloads can name additional write targets (move
// destinations, patch renames, sloppy opens). Parse those from the raw input.
function extractEditPaths(input: Record<string, unknown>, out: string[]): void {
	addPath(out, input.path)
	addPath(out, input.paths)
	addPath(out, input._path)
	if (Array.isArray(input.edits)) {
		for (const entry of input.edits) {
			if (entry && typeof entry === "object") addPath(out, (entry as Record<string, unknown>).rename)
		}
	}
	const text = asText(input.input) ?? asText(input._input)
	if (text === undefined) return
	const lines = text.split("\n").map(line => line.replace(/\r$/, ""))
	const sloppy = lines.some(line => line.startsWith("@@:open "))
	if (sloppy) {
		for (const line of lines) {
			if (line.startsWith("@@:open ")) addPath(out, stripQuotes(line.slice("@@:open ".length).trim()))
			else if (line.startsWith("*** Update File: ")) addPath(out, line.slice("*** Update File: ".length).trim())
		}
		return
	}
	if (lines.some(line => line.startsWith("*** "))) {
		for (const line of lines) {
			if (line.startsWith("*** Move to: ")) {
				addPath(out, line.slice("*** Move to: ".length).trim())
			} else if (
				line.startsWith("*** Add File: ") ||
				line.startsWith("*** Update File: ") ||
				line.startsWith("*** Delete File: ")
			) {
				addPath(out, line.slice(line.indexOf(": ") + 2).trim())
			}
		}
		return
	}
	const headers = lines
		.map(line => hashlineHeaderPath(line.trimEnd()))
		.filter((path): path is string => path !== undefined)
	if (headers.length > 0) {
		out.push(...headers)
		for (const line of lines) {
			const trimmed = line.trimStart()
			if (trimmed.startsWith("MV ")) addPath(out, stripQuotes(trimmed.slice("MV ".length).trim()))
		}
		return
	}
	// Magic mode: a `# path` heading opens each file section, outside code fences.
	let inFence = false
	for (const line of lines) {
		if (line.trimStart().startsWith("```")) {
			inFence = !inFence
			continue
		}
		if (!inFence && line.startsWith("# ")) addPath(out, line.slice(2).trim())
	}
}

function toolWritePaths(toolName: string, input: Record<string, unknown>): string[] {
	const paths: string[] = []
	switch (toolName) {
		case "write":
			addPath(paths, input.path)
			break
		case "edit":
		case "apply_patch":
			extractEditPaths(input, paths)
			break
		case "ast_edit":
			addPath(paths, input.paths)
			addPath(paths, input.path)
			break
		default:
			return []
	}
	return paths
}

function resolveToolPath(cwd: string, path: string): string {
	if (path === "~") return homedir()
	if (path.startsWith("~/")) return resolve(join(homedir(), path.slice(2)))
	return resolve(cwd, path)
}

function outsideWritableRoots(cwd: string, paths: string[]): string | undefined {
	const blocked: string[] = []
	for (const path of paths) {
		if (INTERNAL_URL_PATTERN.test(path)) continue
		const resolved = resolveToolPath(cwd, path)
		if (!isUnderWritableRoot(resolved) && !blocked.includes(resolved)) blocked.push(resolved)
	}
	if (blocked.length === 0) return undefined
	const roots = writableRoots.length > 0 ? writableRoots.join(", ") : "(none)"
	const subject = blocked.length === 1 ? `${blocked[0]} is` : `${blocked.join(", ")} are`
	return `${subject} read-only in this sandbox. Writable roots: ${roots}. Ask the user to run \`/add-dir <dir>\` and then \`/sandbox-restart\`; they approve it in the terminal and the session resumes. Do not work around this with bash or another tool.`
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

	pi.on("tool_call", (event, ctx) => {
		if (!sandboxEnv) return
		const paths = toolWritePaths(event.toolName, event.input as Record<string, unknown>)
		if (paths.length === 0) return
		const reason = outsideWritableRoots(ctx.cwd, paths)
		if (!reason) return
		return { block: true, reason }
	})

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
