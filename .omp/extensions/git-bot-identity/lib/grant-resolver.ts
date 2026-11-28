/**
 * The bot grant resolver shared by every credential path.
 *
 * `createBotGrantResolver` turns a grant mode into an env: `read` grants the
 * bot's transport only (no signing, no hook), `write` resolves the signing key
 * in precedence order (config.json signingKeyFile, then signingKey, then the
 * generated bot key) and grants full bot credentials plus the co-author hook,
 * and `native` returns the no-PAT env omp's in-process commit path consumes.
 *
 * One implementation, two callers:
 *  - index.ts builds it for the in-process grant server (devcontainer, agent pod,
 *    plain omp). There the env points at the bot config dir and read/write gains
 *    the pristine real PATH.
 *  - broker.ts builds it on the host for a sandboxed omp. There the env points
 *    at the sandbox view dir (`/run/gbi`), the co-author hooks are written to
 *    the host creds dir, and no PATH is added because the broker cannot know the
 *    sandbox's PATH.
 *
 * Every request refreshes the config cache first: config.json is re-statted and
 * reloaded only when it changed, so an edited config or a rotated token is
 * picked up on the next call. The resolved signing key id is cached per config
 * version, so an unchanged config never re-runs gpg import or list-secret-keys.
 * Credentials are never written to disk here; they travel only in the returned
 * env.
 */
import {
	createBotConfigCache,
	sameConfigStamp,
	type BotConfigSnapshot,
	type ConfigStamp,
	type SpawnFn,
} from "./config";
import { buildBotCommitEnv, buildBotEnv, installCoauthorHook, type BotEnvConfig } from "./env";
import { ensureBotKey, importBotKey } from "./gpg";
import type { GrantDecision, GrantResolver } from "./grant-server";
import { blockGuidance } from "./guidance";
import type { NativeCommitGrant } from "./native-commit";

/** Injection points for the shared resolver. */
export interface BotGrantResolverOptions {
	/** Host (or in-process) creds dir: config.json and the bot keyring live here. */
	credsDir: string;
	/** Subprocess reader; the pristine spawn in-process, spawnCollect on the host. */
	spawn: SpawnFn;
	/**
	 * Directory the granted env points at for the deny gitconfig, GNUPGHOME and
	 * hooks. Omit for the in-process default (`botConfigDir()` at call time,
	 * preserving the GIT_BOT_CONFIG_DIR override). The broker passes its sandbox
	 * view dir so no creds-dir path reaches the sandbox.
	 */
	envDir?: string;
	/**
	 * Directory `installCoauthorHook` writes. Defaults to `envDir`, or
	 * `botConfigDir()` when neither is set. The broker writes to the host creds
	 * dir while its env points at the sandbox view dir.
	 */
	hooksDir?: string;
	/**
	 * PATH added to read and write grants so the shim's exec of the real git/gh,
	 * and their children, resolve the real binaries. Omitted by the broker.
	 */
	realPath?: string;
	/**
	 * GNUPGHOME for write/native grants. The broker sets this to a sandbox
	 * keyring that additionally carries the bot agent's restricted socket, while
	 * read grants keep the public-only `envDir/gnupg`. In-process (no sandbox)
	 * this is omitted: both classes use the real bot keyring at `envDir/gnupg`.
	 */
	signingGnupg?: string;
}

/** The resolver plus the operations the extension wiring needs from it. */
export interface BotGrantResolver {
	/** The grant server / broker resolver: mode in, env or refusal out. */
	resolver: GrantResolver;
	/** Env for omp's in-process commit path (`/commit`, eval commit). */
	resolveCommitEnv(): Promise<NativeCommitGrant>;
	/** Bot identity for `commit_as_me`'s trailer and dialog; null when unconfigured. */
	getBot(): Promise<{ name: string; email: string } | null>;
	/** Warm (or refresh) the config cache, returning the snapshot. */
	refresh(): Promise<BotConfigSnapshot>;
}

type WriteConfigResult = { ok: true; envConfig: BotEnvConfig } | { ok: false; reason: string };

/**
 * Build the shared resolver. `options.envDir`/`hooksDir`/`realPath` are fixed for
 * the lifetime of the resolver; the config and signing key are re-resolved per
 * request.
 */
export function createBotGrantResolver(options: BotGrantResolverOptions): BotGrantResolver {
	const { credsDir, spawn, envDir, hooksDir, realPath, signingGnupg } = options;
	const configCache = createBotConfigCache(credsDir, spawn);
	/** Write/native envs sign through the agent-hosting keyring when set; read
	 * envs keep the public-only `envDir/gnupg` for verification. */
	const withSigningHome = (env: Record<string, string>): Record<string, string> =>
		signingGnupg === undefined ? env : { ...env, GNUPGHOME: signingGnupg };
	let signingCache: { stamp: ConfigStamp; keyId: string } | null = null;

	const resolveCommon = async () => {
		const snapshot = await configCache.refresh();
		const config = snapshot.config;
		const identity = snapshot.identity;
		if (config === null || identity === null) {
			// Distinguish "never configured" (absent) from a config that exists but
			// is unusable: the latter must name the parse problem, never serve a
			// stale grant.
			const cause =
				snapshot.invalidReason !== null
					? `config.json is invalid: ${snapshot.invalidReason}`
					: snapshot.identityWarning !== null
						? `human co-author identity unresolved: ${snapshot.identityWarning}`
						: "bot credentials absent";
			return { ok: false as const, reason: blockGuidance(cause) };
		}
		const base: BotEnvConfig = {
			name: config.name,
			email: config.email,
			token: config.token,
			humanName: identity.name,
			humanNoreply: identity.email,
		};
		return { ok: true as const, snapshot, base };
	};

	// Write class: full bot credentials + signing for this call. The human
	// keyring is never consulted.
	const resolveWriteConfig = async (
		snapshot: BotConfigSnapshot,
		base: BotEnvConfig,
	): Promise<WriteConfigResult> => {
		const config = snapshot.config;
		if (config === null) return { ok: false, reason: blockGuidance("bot credentials absent") };
		const stamp = snapshot.stamp;
		let signingKey =
			stamp !== null && signingCache !== null && sameConfigStamp(signingCache.stamp, stamp)
				? signingCache.keyId
				: undefined;
		if (signingKey === undefined) {
			try {
				if (config.signingKeyFile !== undefined) {
					const { keyId } = await importBotKey(credsDir, config.signingKeyFile, spawn);
					signingKey = config.signingKey ?? keyId;
				} else if (config.signingKey !== undefined) {
					signingKey = config.signingKey;
				} else {
					const { keyId } = await ensureBotKey(credsDir, config.email, spawn);
					signingKey = keyId;
				}
			} catch (err) {
				return {
					ok: false,
					reason: blockGuidance(`signing key setup failed: ${err instanceof Error ? err.message : String(err)}`),
				};
			}
			if (stamp !== null) signingCache = { stamp, keyId: signingKey };
		}
		return { ok: true, envConfig: { ...base, signingKey } };
	};

	const resolver: GrantResolver = async (mode): Promise<GrantDecision> => {
		const common = await resolveCommon();
		if (!common.ok) return common;
		if (mode === "read") {
			const env = buildBotEnv(common.base, envDir);
			return { ok: true, env: realPath === undefined ? env : { ...env, PATH: realPath } };
		}
		const write = await resolveWriteConfig(common.snapshot, common.base);
		if (!write.ok) return write;
		if (mode === "native") {
			try {
				installCoauthorHook(write.envConfig, hooksDir ?? envDir);
			} catch (err) {
				// Identity and signing still work without the trailer hook.
				console.warn(
					`[git-bot-identity] co-author hook not installed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return { ok: true, env: withSigningHome(buildBotCommitEnv(write.envConfig, envDir)) };
		}
		installCoauthorHook(write.envConfig, hooksDir ?? envDir);
		const env = withSigningHome(buildBotEnv(write.envConfig, envDir));
		return { ok: true, env: realPath === undefined ? env : { ...env, PATH: realPath } };
	};

	// The native `/commit` path never runs `git`, so it needs the identity and
	// signing key directly in the process environment.
	const resolveCommitEnv = async (): Promise<NativeCommitGrant> => {
		const common = await resolveCommon();
		if (!common.ok) return common;
		const write = await resolveWriteConfig(common.snapshot, common.base);
		if (!write.ok) return write;
		try {
			installCoauthorHook(write.envConfig, hooksDir ?? envDir);
		} catch (err) {
			// Identity and signing still work without the trailer hook.
			console.warn(
				`[git-bot-identity] co-author hook not installed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		return { ok: true, env: withSigningHome(buildBotCommitEnv(write.envConfig, envDir)) };
	};

	return {
		resolver,
		resolveCommitEnv,
		refresh: () => configCache.refresh(),
		getBot: async () => {
			const snapshot = await configCache.refresh();
			return snapshot.config === null ? null : { name: snapshot.config.name, email: snapshot.config.email };
		},
	};
}
