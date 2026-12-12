/**
 * Fail-closed guard for omp's in-process commit path.
 *
 * `/commit` and the eval `commit` namespace create the commit with gitoxide in
 * the omp process. They never run a `git` child, so the credential stripping
 * installed for children cannot reach them, and ExtensionAPI offers no seam
 * into that path. They would otherwise commit as the human without the
 * approval dialog `commit_as_me` requires.
 *
 * gitoxide reads identity from the process environment, so an author name git
 * rejects (it contains `<`) makes every such commit fail instead of silently
 * succeeding. Written through libc, not Bun's `process.env` proxy, because
 * native code reads the real process environment. The vars are set once at
 * load and carry no GIT_CONFIG_COUNT: an overlay count would drop the
 * hardening pairs the neutral env installs.
 *
 * The write is one-way: Bun's `process.env` and children spawned from it do not
 * see it, so this guard covers omp's own in-process commit path only. Agent
 * shells fail closed through the credential env instead (no identity in the
 * deny gitconfig).
 */
import { dlopen, FFIType } from "bun:ffi";

interface Libc {
	setenv(key: Buffer, value: Buffer, overwrite: number): number;
	unsetenv(key: Buffer): number;
	getenv(key: Buffer): string | null;
}

let libc: Libc | null | undefined;

function nativeLibc(): Libc {
	if (libc !== undefined) {
		if (libc === null) throw new Error("libc is unavailable");
		return libc;
	}
	try {
		const name = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
		libc = dlopen(name, {
			setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
			unsetenv: { args: [FFIType.cstring], returns: FFIType.i32 },
			getenv: { args: [FFIType.cstring], returns: FFIType.cstring },
		}).symbols as unknown as Libc;
		return libc;
	} catch {
		libc = null;
		throw new Error("libc is unavailable");
	}
}

function cstring(value: string): Buffer {
	return Buffer.from(`${value}\0`);
}

/**
 * Write `env` into the process's real environment. A key mapped to `undefined`
 * is unset. Returns an idempotent restore, which tests use.
 */
export function applyNativeEnv(env: Record<string, string | undefined>): () => void {
	const symbols = nativeLibc();
	const previous = new Map<string, string | null>();
	for (const key of Object.keys(env)) previous.set(key, symbols.getenv(cstring(key)));

	const write = (): void => {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) symbols.unsetenv(cstring(key));
			else symbols.setenv(cstring(key), cstring(value), 1);
		}
	};
	const restore = (): void => {
		for (const [key, value] of previous) {
			if (value === null) symbols.unsetenv(cstring(key));
			else symbols.setenv(cstring(key), cstring(value), 1);
		}
	};

	try {
		write();
	} catch (err) {
		restore();
		throw err;
	}
	return restore;
}

/**
 * The identity gitoxide refuses: a `<` in the author name is invalid, so the
 * commit fails with "must not contain" instead of falling back to the human.
 */
export function failClosedNativeEnv(): Record<string, string> {
	const name = "commit-as-me-unconfigured<";
	const email = "unconfigured@invalid";
	return {
		GIT_AUTHOR_NAME: name,
		GIT_AUTHOR_EMAIL: email,
		GIT_COMMITTER_NAME: name,
		GIT_COMMITTER_EMAIL: email,
	};
}

/** Install the guard once at load and warn once about the disabled path. */
export function installNativeCommitGuard(): void {
	try {
		applyNativeEnv(failClosedNativeEnv());
	} catch (err) {
		console.warn(
			`[commit-as-me] cannot disable the native commit path: ${err instanceof Error ? err.message : String(err)}`,
		);
		return;
	}
	console.warn(
		"[commit-as-me] omp's built-in /commit and the eval commit helper are disabled; use the commit_as_me tool (human approval, signed with the human key).",
	);
}
