/**
 * Host broker for a sandboxed omp.
 *
 * The bubblewrap sandbox must never see the bot's secrets: config.json (the
 * PAT), signing-key.asc, or the host bot keyring. bin/omp-sandbox starts this
 * process on the host and binds only its grant socket into the sandbox at
 * /run/gbi/grant.sock. The extension inside the sandbox asks for an env over
 * that socket and never reads the creds dir.
 *
 * It serves the same protocol as the in-process grant server
 * (lib/grant-server.ts): `GET read`, `GET write`, and `GET native`. The env it
 * returns points at the sandbox view dir (/run/gbi/hooks, /run/gbi/gnupg,
 * /run/gbi/deny-gitconfig), never at the host creds dir, so no host path reaches
 * the sandbox. Read grants use `/run/gbi/gnupg` (public keyring only, so
 * `gpg -K` there lists no secret keys); write/native grants use
 * `/run/gbi/gnupg-sign`, which adds the forwarded restricted agent socket that
 * can sign but not export. The co-author hooks are written to the host creds
 * dir, which the wrapper binds read-only at /run/gbi/hooks. The bot signing key is resolved on
 * the host and the host bot gpg-agent is launched, so gpg inside the sandbox can
 * sign through its restricted extra socket.
 *
 * Config is read live through lib/config.ts, so a rotated PAT takes effect on
 * the next grant without restarting the broker.
 *
 * Usage (from bin/omp-sandbox):
 *   BUN_BE_BUN=1 "$real_omp" broker.ts \
 *     --socket <host sock> --creds-dir <host ~/.config/git-bot-identity> \
 *     --view-dir /run/gbi
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnCollect, type SpawnFn } from "./lib/config";
import { createBotGrantResolver, type BotGrantResolver } from "./lib/grant-resolver";
import { getGrantServer, type GrantResolver } from "./lib/grant-server";

export interface BrokerArgs {
	/** Host unix-socket path the wrapper binds into the sandbox. */
	socket: string;
	/** Host creds dir: config.json, hooks and the bot keyring live here. */
	credsDir: string;
	/** Sandbox view dir the returned env points at (/run/gbi). */
	viewDir: string;
}

interface BrokerOptions extends BrokerArgs {
	/** Subprocess reader (tests inject a fake; production uses spawnCollect). */
	spawn?: SpawnFn;
}

export interface BrokerHandle {
	socketPath: string;
	stop(): void;
}

/**
 * Parse the broker CLI. Every flag is required; a missing or value-less flag is
 * a launch error, so the wrapper degrades to "no bot access" instead of running
 * a half-configured broker.
 */
export function parseBrokerArgs(argv: string[]): BrokerArgs {
	const values = new Map<string, string>();
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (flag === undefined || !flag.startsWith("--")) throw new Error(`unexpected argument: ${flag ?? "(none)"}`);
		if (value === undefined || value === "" || value.startsWith("--")) {
			throw new Error(`missing value for ${flag}`);
		}
		values.set(flag, value);
	}
	const socket = values.get("--socket");
	const credsDir = values.get("--creds-dir");
	const viewDir = values.get("--view-dir");
	if (socket === undefined) throw new Error("missing --socket");
	if (credsDir === undefined) throw new Error("missing --creds-dir");
	if (viewDir === undefined) throw new Error("missing --view-dir");
	return { socket, credsDir, viewDir };
}

/**
 * Launch the host bot gpg-agent with the bot keyring as its homedir, so the
 * restricted extra socket the wrapper forwards exists. Launched once at broker
 * start; a later grant relaunches only when that socket has gone missing, so a
 * dead agent still self-heals without a fork on every write.
 */
async function ensureBotAgent(credsDir: string, spawn: SpawnFn, force = false): Promise<void> {
	const gnupg = join(credsDir, "gnupg");
	if (!existsSync(gnupg)) return;
	if (!force && existsSync(join(gnupg, "S.gpg-agent.extra"))) return;
	try {
		const res = await spawn(["gpgconf", "--launch", "gpg-agent"], { GNUPGHOME: gnupg });
		if (res.exitCode !== 0) {
			console.warn(
				`[git-bot-identity] bot gpg-agent did not start: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
			);
		}
	} catch (err) {
		console.warn(`[git-bot-identity] bot gpg-agent did not start: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * Start the broker: resolve the bot signing key on the host, install the
 * co-author hooks there, launch the bot gpg-agent, then bind the grant socket.
 * The key resolution happens before the socket appears so the wrapper, which
 * waits for the socket and then stages the public keyring, copies the key that
 * will actually sign.
 */
export async function createBroker(options: BrokerOptions): Promise<BrokerHandle> {
	const { socket, credsDir, viewDir } = options;
	const spawn = options.spawn ?? spawnCollect;
	const bot = createBotGrantResolver({
		credsDir,
		spawn,
		envDir: viewDir,
		hooksDir: credsDir,
		// Signing needs the bot agent's socket, which the wrapper forwards into
		// this keyring. The plain `viewDir/gnupg` stays public-only so listing it
		// shows no secret keys.
		signingGnupg: join(viewDir, "gnupg-sign"),
	});

	const snapshot = await bot.refresh();
	if (snapshot.identityWarning !== null) {
		console.warn(`[git-bot-identity] human identity unresolved: all grants stay blocked: ${snapshot.identityWarning}`);
	}
	// Provision the signing key BEFORE the socket appears: the wrapper waits for
	// the socket and then stages the public keyring, so the key that will sign
	// must already be in it. A refusal here is not fatal: the broker still
	// listens and reports the same refusal per request.
	const key = await bot.ensureSigningKey();
	if (!key.ok && snapshot.config !== null) {
		console.warn(`[git-bot-identity] broker provisioning refused: ${key.reason}`);
	}
	// One launch at startup; the per-grant path only relaunches if the extra
	// socket vanished.
	await ensureBotAgent(credsDir, spawn, true);

	// Bind as soon as the key is in place. The co-author hooks are mounted
	// read-only from the creds dir, so write them now (a no-op when current)
	// while the launch waiters can already connect.
	const server = getGrantServer(credsDir, resolver(credsDir, bot, spawn), { socketPath: socket });
	const hooks = await bot.ensureCoauthorHook();
	if (!hooks.ok && snapshot.config !== null) {
		console.warn(`[git-bot-identity] co-author hook not installed: ${hooks.reason}`);
	}
	return { socketPath: server.socketPath, stop: () => server.stop() };
}

/** The grant resolver: the bot resolver plus an agent relaunch when the extra
 * socket is missing before a signing grant. */
function resolver(credsDir: string, bot: BotGrantResolver, spawn: SpawnFn): GrantResolver {
	return async mode => {
		const decision = await bot.resolver(mode);
		if (decision.ok && (mode === "write" || mode === "native")) await ensureBotAgent(credsDir, spawn);
		return decision;
	};
}

/** CLI entry point. Keeps the process alive to serve grants. */
async function main(argv: string[]): Promise<void> {
	let args: BrokerArgs;
	try {
		args = parseBrokerArgs(argv);
	} catch (err) {
		process.stderr.write(`git-bot-identity broker: ${err instanceof Error ? err.message : String(err)}\n`);
		process.stderr.write("usage: broker.ts --socket <path> --creds-dir <path> --view-dir <path>\n");
		process.exit(2);
	}
	const handle = await createBroker(args);
	const shutdown = (): never => {
		handle.stop();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	// The wrapper's trap cannot run when it is SIGKILLed, which reparents this
	// process. Poll the parent id so an orphaned broker does not serve a dead
	// sandbox (and keeps a socket path alive) after the wrapper is gone.
	const parentPid = process.ppid;
	setInterval(() => {
		if (process.ppid !== parentPid) shutdown();
	}, 2000);
	// The grant server unrefs its listener; park the process while it serves.
	await new Promise<void>(() => {});
}

if (import.meta.main) {
	await main(process.argv.slice(2));
}
