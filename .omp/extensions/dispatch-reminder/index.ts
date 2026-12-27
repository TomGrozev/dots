// dispatch-reminder: tell a session to dispatch when it does the legwork itself.
//
// The "Dispatch first" rule (RULES.global.md) asks the model to count its own
// tool calls. Work that grows one small step at a time never prompts that
// count, so this extension keeps it and speaks up at the rule's limit.
//
// It reminds and never blocks: finishing in one or two more calls, or a step
// the user is doing live, is a good reason to carry on.

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent"

// Keep equal to the limit in RULES.global.md, "Dispatch first".
const LIMIT = 15
const REPEAT_EVERY = 5

// Coordination, not legwork.
const UNCOUNTED: Record<string, true> = { task: true, wait: true, todo: true, ask: true }

function reminder(calls: number): string {
	return [
		`[dispatch reminder] You have made ${calls} tool calls of your own since the last user message or dispatch.`,
		'Agent Rules, "Dispatch first": send the remaining work to a worker with the `task` tool now, even if it is one slice.',
		"Put what you have learned in the brief: symptom, files, causes ruled out, what done looks like.",
		"Carry on yourself only if one or two more calls finish the request, or the user is doing this step live with you.",
	].join("\n")
}

export default function (pi: ExtensionAPI) {
	// omp runs this factory once per session, so a subagent has its own count.
	let calls = 0
	const reset = () => {
		calls = 0
	}

	// Fires for user work only, not when a finished background job wakes the session.
	pi.on("before_agent_start", reset)
	pi.on("session_switch", reset)
	pi.on("session_branch", reset)
	// Fires for `task` and for eval's `agent()`, and not for a rejected `task` call.
	pi.on("before_subagent_spawn", reset)

	pi.on("tool_result", event => {
		// A subagent that can spawn workers dispatches too; no task tool means no reminder.
		// A call made inside an eval cell returns to the cell, not to the context.
		if (event.parentToolCallId !== undefined || UNCOUNTED[event.toolName]) return

		calls++
		if (calls < LIMIT || (calls - LIMIT) % REPEAT_EVERY !== 0) return
		if (!pi.getActiveTools().includes("task")) return
		return { additionalContext: reminder(calls) }
	})
}
