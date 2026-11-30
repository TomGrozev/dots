// advisor-not-opus: turn the advisor off while the main session runs on Opus.
//
// Opus is expensive enough to review its own work; on the cheaper fallback
// models the advisor earns its keep. The base config enables the advisor, and
// this extension only disables it for an Anthropic Opus model and releases that
// disable again otherwise, so an explicit `--advisor off` or a settings-level
// choice is never overwritten.
//
// The session's `model_changed` event is not forwarded to extensions (the
// session-to-extension mapper drops it), so there is no model-change hook to
// bind. Reapply at every run start instead: `before_agent_start` runs before
// each prompt's request, and `agent_start` plus `retry_fallback_applied` cover
// runs that begin without a prompt (queued work, an auto-retry fallback). A
// switch made mid-turn takes effect at the next run start, which is the next
// point the advisor could review anyway.

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent"
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry"

const OPUS_PREFIX = "anthropic/claude-opus"

function syncAdvisor(pi: ExtensionAPI, ctx: ExtensionContext): void {
	// The advisor is a main-session feature; a subagent's model must not flip it.
	if (ctx.agent.kind !== "main") return

	const model = ctx.models.current() ?? ctx.model
	if (!model) return

	const enabled = lookup("advisor.enabled")
	if (!enabled) return

	if (`${model.provider}/${model.id}`.startsWith(OPUS_PREFIX)) {
		if (enabled.get(pi.pi.settings) !== false) enabled.override(pi.pi.settings, false)
	} else {
		enabled.clearOverride(pi.pi.settings)
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => syncAdvisor(pi, ctx))
	pi.on("session_switch", (_event, ctx) => syncAdvisor(pi, ctx))
	pi.on("session_branch", (_event, ctx) => syncAdvisor(pi, ctx))
	pi.on("before_agent_start", (_event, ctx) => syncAdvisor(pi, ctx))
	pi.on("agent_start", (_event, ctx) => syncAdvisor(pi, ctx))
	pi.on("retry_fallback_applied", (_event, ctx) => syncAdvisor(pi, ctx))
}
