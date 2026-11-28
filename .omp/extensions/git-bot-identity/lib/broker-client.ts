/**
 * Client for the host broker's grant socket, used by the extension when it runs
 * inside the bubblewrap sandbox (`OMP_SANDBOX=1`).
 *
 * In the sandbox the extension holds no credentials and never reads config.json.
 * `commit_as_me`'s bot branch and omp's native commit path ask the broker over
 * `GBI_GRANT_SOCK` instead, the same protocol the shim's grant client speaks
 * (`GET read|write|native`). The answer's env already points at the sandbox view
 * paths, so it is applied as-is.
 *
 * Unlike lib/grant-client.ts this is an importable module (the extension runs it
 * in-process), not a spawned script. It is deliberately small and dependency
 * free apart from types.
 */
import type { GrantDecision, GrantMode } from "./grant-server";

/** Fail fast if the socket accepts but never answers, so a call cannot hang. */
const TIMEOUT_MS = 5000;

/** Ask the broker at `socketPath` for `mode`'s env. */
export async function requestGrant(socketPath: string, mode: GrantMode): Promise<GrantDecision> {
	try {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
		try {
			Bun.connect<{ buf: string }>({
				unix: socketPath,
				data: { buf: "" },
				socket: {
					open(socket) {
						socket.write(`GET ${mode}\n`);
					},
					data(socket, chunk) {
						socket.data.buf += chunk.toString();
					},
					end(socket) {
						resolve(socket.data.buf);
					},
					close(socket) {
						resolve(socket.data.buf);
					},
					error(_socket, err) {
						reject(err);
					},
					connectError(_socket, err) {
						reject(err);
					},
				},
			}).catch(reject);
			const raw = await promise;
			return parseReply(raw, socketPath);
		} finally {
			clearTimeout(timer);
		}
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		return { ok: false, reason: `grant server unreachable at ${socketPath} (${reason})` };
	}
}

function parseReply(raw: string, socketPath: string): GrantDecision {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false, reason: `grant server unreachable at ${socketPath} (invalid response)` };
	}
	const reply = parsed as { ok?: unknown; env?: unknown; reason?: unknown } | null;
	if (reply !== null && reply.ok === true && typeof reply.env === "object" && reply.env !== null) {
		return { ok: true, env: reply.env as Record<string, string> };
	}
	if (reply !== null && typeof reply.reason === "string" && reply.reason !== "") {
		return { ok: false, reason: reply.reason };
	}
	return { ok: false, reason: `grant server unreachable at ${socketPath} (invalid response)` };
}
