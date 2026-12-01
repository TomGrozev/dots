/**
 * git-bot-identity — omp extension making agent git/gh writes act as a
 * dedicated GitHub account (e.g. `myproject-agent`); the human stays a
 * Co-authored-by trailer.
 *
 * ── Model: strip credentials by default, grant on the shim's own argv ───────
 * Security comes from REMOVING credentials, not from classifying commands —
 * which is the only thing that can cover the eval kernel, subagent shells, and
 * absolute-path invocations that a bash-command classifier never sees.
 *
 *  * Strip by default (init): at load, the omp process environment is
 *    neutralized so every child born afterwards — the bash tool's subprocess,
 *    the persistent eval kernel, task-subagent shells — inherits stripped
 *    GitHub credentials: SSH agent removed, gh token overridden with an invalid
 *    sentinel (which defeats the macOS keyring), git SSH/transport/prompt
 *    disabled, GIT_CONFIG_GLOBAL redirected to a credential-less deny config,
 *    GNUPGHOME pointed at a neutral home, and PATH prefixed with a guidance
 *    shim dir. Public reads still work; every write and private read fails
 *    closed. (Empirically verified.)
 *  * Grant at the shim: the git/gh shim on the neutralized PATH classifies its
 *    own argv — read-only subcommands ask for `read`, anything else for `write`
 *    — and requests the matching env from the in-process grant server
 *    (lib/grant-server.ts) over a 0600 unix socket whose path every shell
 *    inherits as `GBI_GRANT_SOCK`. The server computes the env per request
 *    through the resolver this module supplies: read → the bot's transport
 *    only; write → full bot credentials plus signing-key resolution (config.json
 *    signingKeyFile → signingKey → generated bot key). Any session process that
 *    reaches the socket can obtain bot creds — by design. Credentials never
 *    touch disk: they live only in memory and travel over the socket.
 *  * Refusal: no config/identity → the resolver answers `{ok:false, reason:
 *    blockGuidance("bot credentials absent")}` and the shim prints that reason
 *    and exits 1; a refused read still execs the real binary under the neutral
 *    env. A failed signing-key setup is refused the same way. There is never a
 *    fallback to the human identity.
 *  * Attribution: every granted write commit carries `Co-authored-by: <human>`
 *    via a bot-scoped prepare-commit-msg hook (see lib/env.ts).
 *  * Signing: granted write commits are GPG-signed with the bot's own
 *    passphrase-less key (see lib/gpg.ts + lib/env.ts); a failed key setup
 *    refuses the write.
 *
 * Not hermetic: code that fetches a secret by other means (the keychain via a
 * different tool, a hardcoded token, a raw HTTPS call to the API) is beyond any
 * in-extension boundary. The neutralization closes every credential-REUSE
 * vector; a code-fetches-its-own-secret vector needs launch-level isolation.
 *
 * ── Seam ────────────────────────────────────────────────────────────────────
 *  Init mutates `process.env` once (strip by default), and the pristine
 *  pre-neutralization env is snapshotted ONCE PER PROCESS (keyed by a
 *  `Symbol.for` registry entry, so it survives the module being re-evaluated on
 *  a later bind). Every bind therefore resolves the human identity and the real
 *  PATH from that pristine snapshot, never from an already-overlaid env. The
 *  grant server and its resolver are shared per process per creds dir through
 *  the same `Symbol.for` registry pattern, so re-binds reuse one socket while
 *  the latest bind's resolver answers its requests. Each process installs its
 *  git/gh shim under its own `<credsDir>/shim-<pid>/`, so one process's baked
 *  paths can never break another's; on exit/SIGINT/SIGTERM that dir and the
 *  socket are removed, and stale entries from dead pids are swept at startup.
 *  The extension's own git/gh
 *  reads (human identity lookup, gpg key setup) run through a pristine-env
 *  spawn, so they are never self-blocked. A bind whose identity resolution
 *  throws still returns the overlay and leaves every request refused (distinct
 *  warning) — it never escapes as a load error, which would leave the process
 *  env unguarded.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { spawnCollect, CONFIG_DIR, type SpawnFn } from "./lib/config";
import { createBotGrantResolver } from "./lib/grant-resolver";
import { neutralBaseEnv, writeDenyConfig } from "./lib/neutralize";
import { installShim, installShimCleanup, isShimPathEntry, shimDirFor, sweepStaleShimState } from "./lib/shim";
import { getGrantServer, type GrantDecision } from "./lib/grant-server";
import { requestGrant, requestIdentity } from "./lib/broker-client";
import { isSandboxMode, SANDBOX_SHIM_BASE, SANDBOX_VIEW_DIR, sandboxGrantSocket } from "./lib/sandbox";
import { installSetup } from "./lib/setup";
import { installCommitAsMe } from "./lib/commit-as-me";
import { installNativeCommitEnv, type NativeCommitGrant } from "./lib/native-commit";

interface CreateOptions {
	/** Credentials directory override (tests); defaults to ~/.config/git-bot-identity. */
	credsDir?: string;
	/** Subprocess override (tests); used for git config reads and gpg key setup. */
	spawn?: SpawnFn;
	/** Sandbox-mode override (tests). Production reads OMP_SANDBOX from the env. */
	sandbox?: boolean;
	/** Broker socket override (tests). Production reads GBI_GRANT_SOCK. */
	grantSock?: string;
}

/** Drop every shim dir (this process's, another's) from a PATH value: resolving
 * git/gh through one points a wrapper's REALBIN at itself. */
function withoutShimDirs(pathValue: string, credsDir: string): string {
	return pathValue.split(":").filter(entry => !isShimPathEntry(credsDir, entry)).join(":");
}

/** The pristine env for commit_as_me: the snapshot with `path` installed, the
 * overlay keys the snapshot only carries because it inherited our own overlay
 * removed (so a value the human set survives), and never the grant socket. */
function pristineEnvFrom(
	snapshot: Record<string, string>,
	overlay: Record<string, string>,
	path: string,
): Record<string, string> {
	const pristine: Record<string, string> = { ...snapshot, PATH: path };
	for (const [key, value] of Object.entries(overlay)) {
		if (key !== "PATH" && pristine[key] === value) delete pristine[key];
	}
	delete pristine.GBI_GRANT_SOCK;
	return pristine;
}

/**
 * Registry key for the process-wide pristine-env snapshot. A `Symbol.for` key
 * (not a module-local variable) so the snapshot survives this module being
 * re-evaluated: omp re-imports the extension on every bind (new session,
 * subagent), and a module-local cache would reset while `process.env` stayed
 * neutralized — making the second bind treat the overlay as pristine, so
 * identity resolution would read the credential-less deny gitconfig and fail.
 */
const PRISTINE_ENV_KEY = Symbol.for("omp.git-bot-identity.pristine-env");

/** The pre-neutralization `process.env`, snapshotted on first use in this process. */
function pristineEnvSnapshot(): Record<string, string> {
	const registry = globalThis as unknown as Record<symbol, Record<string, string> | undefined>;
	const existing = registry[PRISTINE_ENV_KEY];
	if (existing) return existing;
	// Copy: `process.env` is mutated in place by the default export.
	const snapshot = { ...process.env } as Record<string, string>;
	registry[PRISTINE_ENV_KEY] = snapshot;
	return snapshot;
}

/** Bind result: the deny overlay to apply to `process.env`, plus the
 * pristine-env spawn the extension's own reads must use. */
interface BotIdentityBind {
	neutralEnv: Record<string, string>;
	pristineSpawn: SpawnFn;
	/** Pre-neutralization env snapshot (real PATH, human config/signing) — used
	 * by `commit_as_me` to run git as the human, untouched by bot overrides. */
	pristineEnv: Record<string, string>;
	/** The bot identity for `commit_as_me`'s trailer, refreshed from config.json
	 * on demand; null when unconfigured. A getter (not a load-time snapshot) so a
	 * config written or edited after bind is visible without a rebind. */
	getBot: () => Promise<{ name: string; email: string } | null>;
	/** In-process bot write-class env resolver — the grant server's own resolver,
	 * reused by `commit_as_me` when the human picks the bot at the dialog. */
	resolveBotWriteEnv: () => Promise<GrantDecision>;
	/** Env for omp's in-process commit path, which never runs `git`. */
	resolveBotCommitEnv: () => Promise<NativeCommitGrant>;
}

/**
 * Extension factory with injection points for tests: `credsDir` redirects
 * config discovery and neutral-scaffold writes, so no production path is
 * touched from tests; `spawn` overrides the git-config/gpg reader (a
 * pristine-env Bun.spawn by default) so tests never shell out.
 *
 * Returns the neutral env overlay to apply to the omp process (strip by
 * default). `createDefault` deliberately does NOT mutate `process.env` itself —
 * the production default export does, keeping unit tests free of global env
 * mutation.
 */
export async function createDefault(options: CreateOptions = {}): Promise<BotIdentityBind> {
	// Inside the bubblewrap sandbox the wrapper owns the credential boundary:
	// the creds dir is not mounted, config.json is unreadable, and the host
	// broker answers grants over GBI_GRANT_SOCK. Never read the creds dir here.
	if (options.sandbox ?? isSandboxMode()) return createSandboxBind(options);
	const credsDir = options.credsDir ?? CONFIG_DIR;
	// Process-wide pristine snapshot, taken at first bind before the default
	// export neutralizes process.env — so later binds (subagents, new sessions)
	// still resolve identity and the real PATH from the un-overlaid env.
	// The shim dir is filtered out of PATH even here: an omp process launched
	// from an agent shell inherits the neutralized env as its "pristine"
	// snapshot. Resolving git through it would point the shared shim's REALBIN
	// at itself (writes re-enter the shim without a socket and block; reads loop
	// forever), and the extension's own git reads and commit_as_me would loop too.
	const shimDir = shimDirFor(credsDir);
	const snapshot = pristineEnvSnapshot();
	// The real PATH — used both to resolve the real git/gh for the shim and to
	// restore transport on granted calls. Both this process's `shim-<pid>` dir
	// and any other process's shim dir (and the legacy shared `shim`) are
	// filtered out.
	const realPath = withoutShimDirs(snapshot.PATH ?? "", credsDir);
	const denyConfigPath = join(credsDir, "deny-gitconfig");
	const neutralGnupg = join(credsDir, "neutral-gnupg");
	// The same inheritance carries the rest of the neutral overlay: with the
	// deny GIT_CONFIG_GLOBAL the human identity is unreadable (every write is
	// refused), and the sentinel tokens/GNUPGHOME would leak into commit_as_me.
	// Drop each overlay key only when it holds the overlay's own value, so a
	// value the human set themselves survives; the grant socket never belongs.
	const overlay = neutralBaseEnv({ shimDir, denyConfigPath, gnupgHome: neutralGnupg, realPath: "", grantSock: "" });
	const pristineEnv = pristineEnvFrom(snapshot, overlay, realPath);
	// A pristine-env spawn for the extension's OWN reads (human identity, gpg
	// key setup), so they are never self-blocked by the neutral overlay.
	const pristineSpawn: SpawnFn = (cmd, env) => spawnCollect(cmd, env, pristineEnv);
	const spawn = options.spawn ?? pristineSpawn;

	// The shared resolver serves the grant server below, commit_as_me's bot
	// branch, and omp's native commit path. It warms the config cache once here
	// so the initial refusal state reflects the config at bind, and a broken
	// identity warns distinctly at load. A broken identity must NOT escape as a
	// load error: the default export installs the neutral overlay only after this
	// returns, so throwing here would leave the process env unguarded
	// (fail-open). A null identity keeps every request refused.
	const bot = createBotGrantResolver({ credsDir, spawn, realPath });
	const initialConfig = await bot.refresh();
	if (initialConfig.identityWarning !== null) {
		console.warn(
			`[git-bot-identity] human identity unresolved: all git/gh writes stay blocked: ${initialConfig.identityWarning}`,
		);
	}

	// Scaffold the neutral environment (strip by default), unconditionally, so
	// the eval kernel is credential-neutral whether or not the bot is
	// configured. The guidance shim resolves the real git/gh via the pristine
	// PATH; the deny config strips any inherited credential helper.
	writeDenyConfig(denyConfigPath);
	mkdirSync(neutralGnupg, { recursive: true, mode: 0o700 });
	const realGit = Bun.which("git", { PATH: realPath }) ?? "git";
	const realGh = Bun.which("gh", { PATH: realPath }) ?? "gh";

	// One server per process per creds dir, shared across binds. This bind's
	// resolver becomes the live one.
	const grant = getGrantServer(credsDir, bot.resolver);
	// Sweep per-instance state left by dead processes (sockets and `shim-<id>`
	// dirs) plus the legacy shared `shim/`, before installing this process's
	// shim: a crashed predecessor's dir must never be mistaken for ours.
	// Liveness is probed on the socket, not the pid, because a pid from another
	// PID namespace (a sandboxed omp) must never be judged dead.
	await sweepStaleShimState(credsDir);
	try {
		installShim(credsDir, { git: realGit, gh: realGh, runtime: process.execPath });
	} catch (err) {
		// A resolved real git/gh inside the creds dir would make a wrapper exec
		// itself; refuse to install it. Warn and carry on: the neutral env still
		// strips credentials, so writes fail closed even without the guidance shim.
		console.warn(`[git-bot-identity] shim not installed: ${err instanceof Error ? err.message : String(err)}`);
	}
	// Remove this process's shim dir and grant socket on exit/SIGINT/SIGTERM.
	installShimCleanup({ shimDir, socketPath: grant.socketPath });
	const neutralEnv = neutralBaseEnv({ shimDir, denyConfigPath, gnupgHome: neutralGnupg, realPath, grantSock: grant.socketPath });

	return {
		neutralEnv,
		pristineSpawn,
		pristineEnv,
		getBot: bot.getBot,
		resolveBotWriteEnv: async () => bot.resolver("write"),
		resolveBotCommitEnv: bot.resolveCommitEnv,
	};
}

/**
 * Sandbox bind: the wrapper (bin/omp-sandbox) already built the credential
 * boundary, so there is nothing to neutralize, sweep, serve, or read here.
 *
 *  - No config.json: the creds dir is not mounted, and reading it would only
 *    fail. Identity and signing come from the host broker over GBI_GRANT_SOCK.
 *  - No in-process grant server: the broker is the only grant server. The env
 *    keeps the wrapper's socket path.
 *  - No creds-dir sweep and no shim cleanup: /tmp is a per-run tmpfs, so a
 *    crashed sandbox's shim and socket vanish with it.
 *  - The shim is installed under /tmp/gbi-shim, never the creds dir, because
 *    the creds dir is absent and /tmp is writable.
 *
 * The neutral overlay points only at wrapper-provided view paths (/run/gbi), so
 * no creds-dir path can reach a child.
 */
async function createSandboxBind(options: CreateOptions): Promise<BotIdentityBind> {
	// The process env is already the wrapper's sandbox env. Copy it rather than
	// use the process-wide pristine snapshot: that snapshot may belong to a host
	// bind and must never leak host paths or values into the sandbox.
	const snapshot = { ...process.env } as Record<string, string>;
	const shimDir = shimDirFor(SANDBOX_SHIM_BASE);
	// Drop any sandbox shim dir inherited from a previous bind, so the real PATH
	// used by commit_as_me never routes human git through the bot shim.
	const sandboxPath = withoutShimDirs(snapshot.PATH ?? "", SANDBOX_SHIM_BASE);
	const grantSock = options.grantSock ?? sandboxGrantSocket();
	const denyConfigPath = join(SANDBOX_VIEW_DIR, "deny-gitconfig");
	const gnupgHome = join(SANDBOX_VIEW_DIR, "gnupg");
	const overlay = neutralBaseEnv({ shimDir, denyConfigPath, gnupgHome, realPath: sandboxPath, grantSock });
	// Pristine for commit_as_me's human path: the wrapper env with this overlay
	// removed where it merely repeats it, and never the broker socket.
	const pristineEnv = pristineEnvFrom(snapshot, overlay, sandboxPath);
	const pristineSpawn: SpawnFn = (cmd, env) => spawnCollect(cmd, env, pristineEnv);
	const spawn = options.spawn ?? pristineSpawn;

	const realGit = Bun.which("git", { PATH: sandboxPath }) ?? "git";
	const realGh = Bun.which("gh", { PATH: sandboxPath }) ?? "gh";
	try {
		installShim(SANDBOX_SHIM_BASE, { git: realGit, gh: realGh, runtime: process.execPath });
	} catch (err) {
		console.warn(`[git-bot-identity] shim not installed: ${err instanceof Error ? err.message : String(err)}`);
	}

	return {
		neutralEnv: overlay,
		pristineSpawn,
		pristineEnv,
		// The bot identity for commit_as_me's dialog and trailer comes from an
		// identity-only grant: the broker re-reads config.json, so a rotated
		// config needs no rebind, and no PAT crosses the socket for a dialog.
		// null when the broker is unreachable or the bot is unconfigured, which
		// omits the bot row rather than inventing an identity.
		getBot: () => requestIdentity(grantSock),
		resolveBotWriteEnv: () => requestGrant(grantSock, "write"),
		resolveBotCommitEnv: () => requestGrant(grantSock, "native"),
	};
}

export default async function (pi: ExtensionAPI) {
	const { neutralEnv, pristineSpawn, pristineEnv, getBot, resolveBotWriteEnv, resolveBotCommitEnv } =
		await createDefault();
	// Register the interactive setup wizard + on-launch prompt BEFORE the env is
	// neutralized: the wizard must run through the pristine (`pristineSpawn`)
	// spawn captured above so its gh/gpg subprocesses are never self-blocked.
	// Inside the sandbox the command refuses and the nudge is skipped, because
	// the creds dir is absent there.
	installSetup(pi, { credsDir: CONFIG_DIR, spawn: pristineSpawn, sandbox: isSandboxMode() });
	// Register the human-identity commit tool. It runs git with `pristineEnv`
	// (real PATH, human config/signing), so it is unaffected by the neutral
	// overlay installed below.
	installCommitAsMe(pi, { getBot, humanEnv: pristineEnv, resolveBotWriteEnv });
	// The native `/commit` path creates commits in-process and never sees the
	// shim; this writes the bot env where gitoxide reads it.
	await installNativeCommitEnv(pi, resolveBotCommitEnv);
	// Strip by default: neutralize the omp process env so every child born after
	// this — the bash subprocess, the persistent eval kernel, subagent shells —
	// inherits stripped credentials. The shim re-requests creds from the grant
	// server for the invocations it classifies as writes. Done here (not in
	// createDefault) so unit tests stay free of global env mutation.
	Object.assign(process.env, neutralEnv);
	delete process.env.SSH_AUTH_SOCK;
}
