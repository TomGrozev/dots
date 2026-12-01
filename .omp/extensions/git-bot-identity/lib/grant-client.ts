/**
 * Grant client: the git/gh shim's credential-request helper.
 *
 * The shim (lib/shim.ts) runs this file as `BUN_BE_BUN=1 "$RUNTIME" "$CLIENT"`,
 * where RUNTIME is the shim's `runtime` (omp passes `process.execPath`). Under a
 * compiled omp install execPath IS the omp binary, so `BUN_BE_BUN=1` is what
 * makes it run this script as plain bun instead of booting a whole omp session;
 * without it, every git/gh call would start an omp that itself ran git through
 * the shim, recursing until memory ran out.
 *
 * It reads the socket path and the requested mode (`read` | `write` | `native`)
 * from its own env, asks the grant server (lib/grant-server.ts) for that mode's
 * env, and prints POSIX-shell `export KEY=value` lines on stdout, exiting 0 iff
 * the server granted. Values are single-quoted so the caller can `eval` them;
 * the token never reaches argv or disk.
 *
 * On refusal or failure it prints ONE line on stdout behind the fixed
 * `GBIERR ` prefix (lib/grant-protocol.ts) and exits 1. The shim never evals a
 * failed run, strips the prefix, and prints the rest: no temp file, no stderr
 * capture, and a refused read can be told apart from a granted one by the exit
 * status alone. A transport/protocol failure gets a distinct
 * `grant server unreachable at <sock> (<reason>)` line so a write blocked by an
 * unreachable server is not mistaken for a refused grant.
 *
 * Deliberately spawn-free: it must never start a child process, or a mis-set
 * PATH could recurse back into the shim. It imports only
 * lib/grant-protocol.ts, which is itself import-free at runtime. The
 * `export {}` keeps it a module so top-level await is legal.
 */
import {
	GRANT_ERROR_PREFIX,
	parseGrantReply,
	requestGrantRaw,
	unreachableReason,
	type ShimGrantMode,
} from "./grant-protocol";

const sock = process.env.GBI_GRANT_SOCK;
const rawMode = process.env.GBI_GRANT_MODE;
if (!sock || (rawMode !== "read" && rawMode !== "write" && rawMode !== "native")) process.exit(1);
const mode: ShimGrantMode = rawMode;

const reply = await requestGrantRaw(sock, mode);
const decision = reply.ok ? parseGrantReply(reply.raw) : null;
if (decision === null) {
	const reason = reply.ok ? "invalid response" : reply.reason;
	process.stdout.write(GRANT_ERROR_PREFIX + unreachableReason(sock, reason).replace(/\s+/g, " ").trim() + "\n");
	process.exit(1);
}
if (!decision.ok) {
	process.stdout.write(GRANT_ERROR_PREFIX + decision.reason.replace(/\s+/g, " ").trim() + "\n");
	process.exit(1);
}

const shQuote = (value: unknown): string => "'" + String(value).replaceAll("'", "'\\''") + "'";
let code = "";
for (const [key, value] of Object.entries(decision.env)) {
	code += "export " + key + "=" + shQuote(value) + "\n";
}
process.stdout.write(code);

export {};
