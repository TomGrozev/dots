/**
 * Credential neutralization: strip GitHub credentials from the omp process env.
 *
 * Security here comes from REMOVING credentials, not from classifying
 * commands: the eval kernel, subagent shells and absolute-path invocations
 * (`/usr/bin/git push`) all bypass any command classifier, but none can
 * conjure a credential the environment never carried. At load the omp process
 * env is neutralized, so every child born afterwards (the bash tool's
 * subprocess, the persistent eval kernel, task-subagent shells) inherits
 * stripped credentials. Public reads still work; every write and private read
 * fails closed. (Empirically verified.)
 *
 * Fail-closed guarantees, empirically verified:
 *  - a bogus GH_TOKEN forces `gh` to 401 over any secret keyring;
 *  - SSH_AUTH_SOCK unset/empty + GIT_SSH_COMMAND=false + a neutral
 *    GIT_CONFIG_GLOBAL + GIT_TERMINAL_PROMPT=0 make git writes, SSH and
 *    private-HTTPS fail closed, while anonymous public HTTPS reads still work.
 *
 * Pure/leaf module: the ONLY side effect is the file write inside
 * `writeDenyConfig`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Value written into the token vars so a leaked env can never be mistaken
 * for a real credential — any consumer that treats it as a token gets a fail. */
export const NO_CREDS_SENTINEL = "git-bot-identity-no-creds";

/**
 * Git config text that disables credential retrieval: a `[credential]`
 * section with an empty `helper =`, which resets any inherited credential
 * helper. No identity, no insteadOf. Trailing newline.
 */
export function denyConfigContent(): string {
	return `[credential]\n\thelper =\n`;
}

/**
 * Command-line-scope git config applied to EVERY environment the extension
 * builds. Command scope is applied after
 * local config, so these beat a hostile repo's `.git/config`:
 *  - `core.fsmonitor=false` disables a repo-nominated fsmonitor hook, which git
 *    would otherwise run as the caller during a plain `git status`;
 *  - `diff.external=` resets an external diff driver (it runs arbitrary code);
 *  - `core.sshCommand=` resets a repo-nominated SSH command;
 *  - `credential.helper=` (empty) resets the credential-helper list.
 * The neutral overlay also sets GIT_CONFIG_NOSYSTEM, so /etc/gitconfig cannot
 * reintroduce any of them.
 */
export const HARDENING_CONFIG_PAIRS: ReadonlyArray<[string, string]> = [
	["core.fsmonitor", "false"],
	["diff.external", ""],
	["core.sshCommand", ""],
	["credential.helper", ""],
];

/** The hardening pairs as GIT_CONFIG_COUNT/KEY_n/VALUE_n env entries. */
export function hardeningConfigEnv(): Record<string, string> {
	const env: Record<string, string> = { GIT_CONFIG_COUNT: String(HARDENING_CONFIG_PAIRS.length) };
	HARDENING_CONFIG_PAIRS.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = key;
		env[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	return env;
}

/** Paths the neutral overlay is built around. */
interface NeutralPaths {
	/** Path to the deny config file wired in as GIT_CONFIG_GLOBAL. */
	denyConfigPath: string;
	/** Empty GnuPG home handed to git so it never reaches the real keyring. */
	gnupgHome: string;
}

/**
 * Compose the deny overlay applied to the omp process env and to every child
 * spawned with an explicit env. The caller also deletes SSH_AUTH_SOCK from
 * `process.env` as well (the empty value below covers only explicit-env
 * spawns).
 */
export function neutralBaseEnv(p: NeutralPaths): Record<string, string> {
	return {
		// System config is out of the trust boundary: /etc/gitconfig could
		// re-add an insteadOf, ssh command, or credential helper the overlay
		// exists to strip.
		GIT_CONFIG_NOSYSTEM: "1",
		...hardeningConfigEnv(),
		GIT_CONFIG_GLOBAL: p.denyConfigPath,
		GIT_SSH_COMMAND: "false",
		GIT_TERMINAL_PROMPT: "0",
		GH_TOKEN: NO_CREDS_SENTINEL,
		GITHUB_TOKEN: NO_CREDS_SENTINEL,
		GH_ENTERPRISE_TOKEN: NO_CREDS_SENTINEL,
		GNUPGHOME: p.gnupgHome,
		SSH_AUTH_SOCK: "",
	};
}

/**
 * Write the deny config file. Creates the parent dir (0o700) if needed and
 * writes the config (0o600). Idempotent: safe to call repeatedly.
 */
export function writeDenyConfig(path: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, denyConfigContent(), { mode: 0o600 });
}
