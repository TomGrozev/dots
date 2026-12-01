/**
 * Client for the host broker's grant socket, used by the extension when it runs
 * inside the bubblewrap sandbox (`OMP_SANDBOX=1`).
 *
 * In the sandbox the extension holds no credentials and never reads config.json.
 * `commit_as_me`'s bot branch and omp's native commit path ask the broker over
 * `GBI_GRANT_SOCK` instead, the same protocol the shim's grant client speaks
 * (`GET read|write|native|identity`). The answer's env already points at the
 * sandbox view paths, so it is applied as-is.
 *
 * Unlike lib/grant-client.ts this is an importable module (the extension runs it
 * in-process), not a spawned script. It is deliberately small: the wire protocol
 * lives in lib/grant-protocol.ts, shared with the spawned client.
 */
import {
	parseGrantReply,
	requestGrantRaw,
	unreachableReason,
	type GrantDecision,
	type GrantMode,
} from "./grant-protocol";

/** The bot identity for display, with no PAT. */
export interface BotIdentity {
	name: string;
	email: string;
}

/** Ask the broker at `socketPath` for `mode`'s env. */
export async function requestGrant(socketPath: string, mode: GrantMode): Promise<GrantDecision> {
	const reply = await requestGrantRaw(socketPath, mode);
	if (!reply.ok) return { ok: false, reason: unreachableReason(socketPath, reply.reason) };
	const decision = parseGrantReply(reply.raw);
	if (decision === null) return { ok: false, reason: unreachableReason(socketPath, "invalid response") };
	return decision;
}

/** Ask the broker for the bot identity only. Never requests a PAT. */
export async function requestIdentity(socketPath: string): Promise<BotIdentity | null> {
	const decision = await requestGrant(socketPath, "identity");
	if (!decision.ok) return null;
	const name = decision.env.GIT_AUTHOR_NAME;
	const email = decision.env.GIT_AUTHOR_EMAIL;
	return name !== undefined && email !== undefined && name !== "" && email !== "" ? { name, email } : null;
}
