import { expect, test } from "bun:test"
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent"
import dispatchReminder from "./index"

type Handler = (event: unknown, ctx: unknown) => { additionalContext?: string } | undefined

function session({ kind = "main", tools = ["read", "task"] } = {}) {
	const handlers = new Map<string, Handler>()
	dispatchReminder({
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		getActiveTools: () => tools,
	} as unknown as ExtensionAPI)
	const emit = (event: string, payload: object = {}) => {
		const handler = handlers.get(event)
		if (handler === undefined) throw new Error(`no handler for ${event}`)
		return handler(payload, { agent: { kind } })
	}
	// Returns the 1-based positions, within these calls, that carried a reminder.
	const run = (count: number, call: object = { toolName: "read" }) =>
		Array.from({ length: count }, (_, i) => (emit("tool_result", call)?.additionalContext ? i + 1 : 0)).filter(Boolean)
	return { emit, run }
}

test("reminds at 15 calls and every 5 after that", () => {
	expect(session().run(26)).toEqual([15, 20, 25])
})

test.each(["before_agent_start", "before_subagent_spawn", "session_switch", "session_branch"])(
	"%s starts the count again",
	event => {
		const s = session()
		s.run(14)
		s.emit(event)
		expect(s.run(15)).toEqual([15])
	},
)

test("ignores coordination tools and calls made inside an eval cell", () => {
	const s = session()
	for (const toolName of ["task", "wait", "todo", "ask"]) expect(s.run(20, { toolName })).toEqual([])
	expect(s.run(20, { toolName: "read", parentToolCallId: "eval-1" })).toEqual([])
	expect(s.run(15)).toEqual([15])
})

test("counts a subagent that can spawn workers and stays silent without a task tool", () => {
	expect(session({ kind: "sub" }).run(15)).toEqual([15])
	expect(session({ tools: ["read"] }).run(30)).toEqual([])
})
