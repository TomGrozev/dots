/**
 * commit-as-me: strip GitHub credentials from the omp process, and give the
 * agent one commit path, `commit_as_me`, which requires human approval and runs
 * git with the human's own config and GPG key.
 *
 * Credential stripping is the security boundary (see lib/neutralize.ts): every
 * child born after load inherits it, so writes and private reads fail closed.
 * The human env handed to `commit_as_me` is the pre-neutralization snapshot, so
 * the tool's git runs as the human with no override in the way.
 *
 * Seam: init mutates `process.env` once, and the pristine env is snapshotted
 * ONCE PER PROCESS, keyed by a `Symbol.for` registry entry. omp re-imports the
 * extension on every bind (new session, subagent); a module-local cache would
 * reset while `process.env` stayed neutralized, and the second bind would then
 * take the overlay for pristine.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { installCommitAsMe } from "./lib/commit-as-me";
import { failClosedNativeEnv, installNativeCommitGuard } from "./lib/native-commit";
import { neutralBaseEnv, writeDenyConfig } from "./lib/neutralize";
import { SANDBOX_STATE_DIR, isSandboxMode } from "./lib/sandbox";

/** Scratch dir for the deny gitconfig and the neutral GnuPG home. */
const STATE_DIR = join(homedir(), ".config", "commit-as-me");

interface CreateOptions {
	/** State dir override (tests); defaults to STATE_DIR, or the sandbox tmpfs. */
	stateDir?: string;
	/** Sandbox-mode override (tests). Production reads OMP_SANDBOX from the env. */
	sandbox?: boolean;
}

/** Bind result: the overlay to apply to `process.env`, plus the env the
 * human-approved commit runs with. */
interface CommitAsMeBind {
	neutralEnv: Record<string, string>;
	humanEnv: Record<string, string>;
}

/** Registry key for the process-wide pristine-env snapshot. */
const PRISTINE_ENV_KEY = Symbol.for("omp.commit-as-me.pristine-env");

/** The pre-neutralization `process.env`, snapshotted on first use in this process. */
function pristineEnvSnapshot(): Record<string, string> {
	const registry = globalThis as unknown as Record<symbol, Record<string, string> | undefined>;
	const existing = registry[PRISTINE_ENV_KEY];
	if (existing) return existing;
	// Copy: the default export mutates `process.env` in place.
	const snapshot = { ...process.env } as Record<string, string>;
	registry[PRISTINE_ENV_KEY] = snapshot;
	return snapshot;
}

/**
 * The human env for `commit_as_me`: the snapshot minus every value that merely
 * repeats our own overlay. A nested omp (an agent shell launching omp again)
 * inherits the overlay as its snapshot, and a value the human set themselves
 * must survive; only a value equal to the overlay's is ours to drop. The
 * fail-closed native identity is dropped the same way.
 */
function humanEnvFrom(snapshot: Record<string, string>, overlay: Record<string, string>): Record<string, string> {
	const env = { ...snapshot };
	for (const [key, value] of Object.entries(overlay)) {
		if (env[key] === value) delete env[key];
	}
	for (const [key, value] of Object.entries(failClosedNativeEnv())) {
		if (env[key] === value) delete env[key];
	}
	return env;
}

/**
 * Extension factory with injection points for tests: `stateDir` redirects the
 * deny config and neutral GnuPG home so no production path is touched, and
 * `sandbox` overrides the `OMP_SANDBOX` read.
 *
 * Returns the overlay to apply to the omp process. It deliberately does NOT
 * mutate `process.env` itself; the default export does, keeping unit tests free
 * of global env mutation.
 */
export async function createDefault(options: CreateOptions = {}): Promise<CommitAsMeBind> {
	const sandbox = options.sandbox ?? isSandboxMode();
	const stateDir = options.stateDir ?? (sandbox ? SANDBOX_STATE_DIR : STATE_DIR);
	// Inside the sandbox the wrapper owns credential isolation and $HOME is not
	// writable for our scratch files, so the paths live on the per-run tmpfs.
	// Copy the process env rather than read the process-wide snapshot there: the
	// snapshot may belong to a host bind and must not leak host paths.
	const snapshot = sandbox ? ({ ...process.env } as Record<string, string>) : pristineEnvSnapshot();

	const denyConfigPath = join(stateDir, "deny-gitconfig");
	const gnupgHome = join(stateDir, "gnupg");
	const overlay = neutralBaseEnv({ denyConfigPath, gnupgHome });
	// The sandbox has no human SSH agent or keys; its ~/.ssh/config reaches only
	// the Forgejo agent account's key, so ssh stays usable there. The safety net
	// also refuses every git network command while GIT_SSH_COMMAND is set.
	if (sandbox) delete overlay.GIT_SSH_COMMAND;
	// Scaffold unconditionally: the eval kernel and every shell are
	// credential-neutral whether or not anything is staged.
	writeDenyConfig(denyConfigPath);
	mkdirSync(gnupgHome, { recursive: true, mode: 0o700 });

	return { neutralEnv: overlay, humanEnv: humanEnvFrom(snapshot, overlay) };
}

export default async function (pi: ExtensionAPI) {
	const { neutralEnv, humanEnv } = await createDefault();
	// Register before the env is neutralized: the tool runs git with `humanEnv`
	// (real PATH, human config and signing), so it is unaffected by the overlay.
	installCommitAsMe(pi, { humanEnv });
	// omp's in-process commit path never runs `git`, so the overlay cannot reach
	// it; the guard makes it fail closed and names the tool instead.
	installNativeCommitGuard();
	// Strip by default: every child born after this (the bash subprocess, the
	// persistent eval kernel, subagent shells) inherits the neutral env.
	Object.assign(process.env, neutralEnv);
	delete process.env.SSH_AUTH_SOCK;
}
