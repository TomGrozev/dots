/**
 * The grant-socket wire protocol, shared by the git/gh shim's grant client
 * (lib/grant-client.ts) and the sandbox broker client (lib/broker-client.ts).
 *
 * Deliberately import-free at runtime: grant-client.ts runs this module under a
 * bare runtime from inside every granted git call, so an import here would drag
 * more of the extension (and its boot) into that hot path.
 *
 * Protocol: one request line `GET <mode>\n`, one JSON reply line
 * `{ok:true,env}` or `{ok:false,reason}`. A refusal is the server's verdict; a
 * transport or parse failure is reported separately so a blocked write can tell
 * "the broker is gone" from "the broker refused".
 */

/** Credential classes a client can request. `identity` returns the bot's
 * name/email only (no PAT), for UI that must not see a token. */
export type GrantMode = "read" | "write" | "native" | "identity";

/** Modes the shim's spawned client may request. */
export type ShimGrantMode = "read" | "write" | "native";

/** A grant answer: the env to apply, or a reason the request was refused. */
export type GrantDecision = { ok: true; env: Record<string, string> } | { ok: false; reason: string };

/** Fixed prefix the client writes on stdout for a refusal. Success output is
 * `export KEY=value` lines that the shim evals; the shim strips this prefix and
 * prints the rest, so a refusal is never eval'd. */
export const GRANT_ERROR_PREFIX = "GBIERR ";

/** Fail fast if the socket accepts but never answers (a wedged server), so a
 * write cannot hang forever. */
const TIMEOUT_MS = 5000;

interface SocketData {
	buf: string;
}

export type RawGrant = { ok: true; raw: string } | { ok: false; reason: string };

/** Ask the server at `socketPath` for `mode` and return its raw reply line.
 * Never throws: a connect, timeout or transport failure is a `{ok:false}` with
 * the cause. */
export async function requestGrantRaw(socketPath: string, mode: GrantMode): Promise<RawGrant> {
	try {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		let buf = "";
		const timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
		try {
			Bun.connect<SocketData>({
				unix: socketPath,
				data: { buf: "" },
				socket: {
					open(socket) {
						socket.write("GET " + mode + "\n");
					},
					data(_socket, chunk) {
						buf += chunk.toString();
					},
					end() {
						resolve(buf);
					},
					close() {
						resolve(buf);
					},
					error(_socket, err) {
						reject(err);
					},
					connectError(_socket, err) {
						reject(err);
					},
				},
			}).catch(reject);
			return { ok: true, raw: await promise };
		} finally {
			clearTimeout(timer);
		}
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}

/** Parse a raw reply line. `null` means malformed (neither a grant nor a
 * non-empty refusal), which the callers report as unreachable. */
export function parseGrantReply(raw: string): GrantDecision | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	const reply = parsed as { ok?: unknown; env?: unknown; reason?: unknown } | null;
	if (reply !== null && reply.ok === true && typeof reply.env === "object" && reply.env !== null) {
		return { ok: true, env: reply.env as Record<string, string> };
	}
	if (reply !== null && typeof reply.reason === "string" && reply.reason !== "") {
		return { ok: false, reason: reply.reason };
	}
	return null;
}

/** The one wording both clients use for a transport or protocol failure, so a
 * blocked write says the same thing whether it ran under the shim or in-process. */
export function unreachableReason(socketPath: string, reason: string): string {
	return `git-bot-identity: grant server unreachable at ${socketPath} (${reason})`;
}
