/**
 * In-process grant server: the credential channel between the git/gh shim and
 * the extension.
 *
 * The shim classifies its own argv and asks this server, over a unix socket in
 * the creds dir whose path every shell inherits as `GBI_GRANT_SOCK`, for one of
 * three environments: a read-class `GET read` (bot transport only), a
 * write-class `GET write` (full bot creds + signing), or `GET native` (the
 * no-PAT env omp's in-process commit path consumes). There are no tickets and
 * no per-call state: the server computes the answer on each request through a
 * resolver callback supplied by index.ts, so any process in the omp session that
 * reaches the socket can obtain bot credentials — by design.
 *
 * Credentials are NEVER written to disk by this module: the resolved env travels
 * only over the socket and through the caller's shell. The socket is per-instance
 * (`grant-<id>.sock`, id from lib/shim.ts `instanceId`) and 0600 inside a 0700
 * dir, so no other user can connect. A bind unlinks only this instance's own
 * leftover socket; sockets and shim dirs left by OTHER dead instances are swept
 * at startup by lib/shim.ts `sweepStaleShimState`, never touched here.
 *
 * One server per creds dir per process, shared across binds (omp re-imports the
 * extension per session/subagent) through a `Symbol.for` globalThis registry,
 * mirroring the pristine-env snapshot in index.ts. A re-bind REPLACES the
 * resolver (`getGrantServer` calls `setResolver`), so a shared server always
 * answers with the latest bind's view of config/identity — never a stale one.
 */

import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { instanceId } from "./shim";

import type { GrantDecision, GrantMode } from "./grant-protocol";

/** The credential classes a client can request. `native` is the no-PAT env for
 * omp's in-process commit path (lib/native-commit.ts), served by the host broker
 * so a sandboxed omp never needs the bot secret key. `identity` is name/email
 * only, for UI that must never see the PAT. */
export type { GrantDecision, GrantMode } from "./grant-protocol";

/** Computes the env for a requested mode. index.ts supplies the real one. */
export type GrantResolver = (mode: GrantMode) => GrantDecision | Promise<GrantDecision>;

/** The in-process grant server for one creds dir. */
interface GrantServer {
	/** Absolute unix-socket path every shell reaches via `GBI_GRANT_SOCK`. */
	readonly socketPath: string;
	/** Install the resolver used for subsequent requests. Later binds overwrite
	 * earlier ones so the shared server reflects the latest config/identity. */
	setResolver(resolver: GrantResolver): void;
	/** Stop the listener. Tests only. */
	stop(): void;
}

/**
 * Registry key for the per-process, per-dir grant servers. `Symbol.for` (not a
 * module-local) so re-imports of this module share one server per process, exactly
 * like the pristine-env snapshot.
 */
const REGISTRY_KEY = Symbol.for("omp.git-bot-identity.grant-server");

function registry(): Map<string, GrantServer> {
	const g = globalThis as unknown as Record<symbol, Map<string, GrantServer> | undefined>;
	const existing = g[REGISTRY_KEY];
	if (existing) return existing;
	const created = new Map<string, GrantServer>();
	g[REGISTRY_KEY] = created;
	return created;
}

/**
 * Get (or lazily start) the process-wide grant server for `credsDir`. The
 * second and later binds in the same process reuse the first server's socket but
 * replace its resolver with their own.
 *
 * `options.socketPath` overrides the default per-instance socket under
 * `credsDir`: the host broker binds a fixed path handed to it by the sandbox
 * wrapper. Such a server is keyed by that path, not `credsDir`.
 */
export function getGrantServer(
	credsDir: string,
	resolver: GrantResolver,
	options: { socketPath?: string } = {},
): GrantServer {
	const reg = registry();
	const key = options.socketPath ?? credsDir;
	const existing = reg.get(key);
	if (existing) {
		existing.setResolver(resolver);
		return existing;
	}
	const server = startGrantServer(credsDir, resolver, options.socketPath);
	reg.set(key, server);
	return server;
}

/** Stop the grant server for `credsDir` if one is running. Tests only. */
export function stopGrantServer(credsDir: string): void {
	registry().get(credsDir)?.stop();
}

/** Protocol: one request line `GET read\n`, `GET write\n`, `GET native\n` or
 * `GET identity\n`; one JSON response line. */
async function handleRequest(line: string, resolver: GrantResolver): Promise<GrantDecision> {
	const match = /^GET (read|write|native|identity)\s*$/.exec(line);
	if (!match) {
		return {
			ok: false,
			reason: "malformed request: expected 'GET read', 'GET write', 'GET native' or 'GET identity'",
		};
	}
	return resolver(match[1] as GrantMode);
}

function startGrantServer(credsDir: string, resolver: GrantResolver, socketOverride?: string): GrantServer {
	const socketPath = socketOverride ?? join(credsDir, `grant-${instanceId()}.sock`);
	const registryKey = socketOverride ?? credsDir;
	if (socketOverride === undefined) mkdirSync(credsDir, { recursive: true, mode: 0o700 });
	else mkdirSync(dirname(socketOverride), { recursive: true, mode: 0o700 });
	// A leftover socket from a crashed run of THIS instance can never be live; unlink
	// so bind succeeds. Another instance's socket is never touched here; dead
	// instances' state is swept at startup by sweepStaleShimState (lib/shim.ts).
	rmSync(socketPath, { force: true });

	let currentResolver = resolver;

	const listener = Bun.listen<{ buf: string; answered: boolean }>({
		unix: socketPath,
		data: { buf: "", answered: false },
		socket: {
			open(socket) {
				socket.data = { buf: "", answered: false };
			},
			async data(socket, chunk) {
				if (socket.data.answered) return;
				// Accumulate until the request line's newline arrives; chunks may split.
				socket.data.buf += chunk.toString();
				const nl = socket.data.buf.indexOf("\n");
				if (nl === -1) return;
				socket.data.answered = true;
				const line = socket.data.buf.slice(0, nl);
				let decision: GrantDecision;
				try {
					decision = await handleRequest(line, currentResolver);
				} catch (err) {
					decision = { ok: false, reason: err instanceof Error ? err.message : String(err) };
				}
				socket.end(`${JSON.stringify(decision)}\n`);
			},
			error() {
				/* A misbehaving client must never take down the server. */
			},
		},
	});
	// 0600: only this user can connect. The dir is already 0700.
	chmodSync(socketPath, 0o600);
	// Never keep the omp process (or a test runner) alive for the listener.
	listener.unref();

	return {
		socketPath,
		setResolver(next) {
			currentResolver = next;
		},
		stop() {
			listener.stop(true);
			rmSync(socketPath, { force: true });
			registry().delete(registryKey);
		},
	};
}
