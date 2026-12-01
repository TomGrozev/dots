/**
 * Shared test fixtures: temp dirs, config writers, a stub spawn, and scoped
 * environment overrides. Kept to filesystem/env setup only; assertions stay in
 * the test files.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnFn } from "../lib/config";

/**
 * A fresh temp dir under a SHORT base. `prefix` should end in `-` so mkdtemp
 * keeps the suffix readable. Grant sockets live under these dirs
 * (`grant-<id>.sock`), and a unix socket path must fit the ~104-byte
 * `sun_path` limit; macOS's per-process tmpdir is long enough to overflow it on
 * its own.
 */
export function makeCredsDir(prefix = "gbi-creds-"): string {
	const base = process.platform === "win32" ? tmpdir() : "/tmp";
	return mkdtempSync(join(base, prefix));
}

/** Write `<credsDir>/config.json` from `base` merged with `overrides`. */
export function writeCredsConfig(
	credsDir: string,
	base: Record<string, unknown>,
	overrides: Record<string, unknown> = {},
): void {
	writeFileSync(join(credsDir, "config.json"), JSON.stringify({ ...base, ...overrides }));
}

/**
 * A SpawnFn backed by a lookup table keyed by the command's last argv element
 * (the config key for `git config --get <key>`, the flag for a gpg lookup). A
 * value means exit 0 with that stdout, `null` means exit 1 with empty stdout,
 * and an undeclared command throws: a test's config must never need a
 * subprocess it did not name.
 */
export function stubSpawn(table: Record<string, string | null>): SpawnFn {
	return async (cmd: string[]) => {
		const key = cmd[cmd.length - 1];
		if (key === undefined || !Object.hasOwn(table, key)) {
			throw new Error(`unexpected subprocess: ${cmd.join(" ")}`);
		}
		const value = table[key];
		if (value === null || value === undefined) return { exitCode: 1, stdout: "", stderr: "" };
		return { exitCode: 0, stdout: value, stderr: "" };
	};
}

/**
 * Run `fn` with `pairs` applied to process.env, restoring every touched key
 * afterwards even when `fn` throws. An `undefined` value deletes the key for
 * the duration.
 */
export async function withEnv(
	pairs: Record<string, string | undefined>,
	fn: () => void | Promise<void>,
): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(pairs)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** The ordered command-line-scope config pairs an env's GIT_CONFIG_* encode. */
export function configPairs(env: Record<string, string>): Array<[string, string]> {
	const count = Number(env.GIT_CONFIG_COUNT);
	return Array.from({ length: count }, (_, i) => [
		env[`GIT_CONFIG_KEY_${i}`] as string,
		env[`GIT_CONFIG_VALUE_${i}`] as string,
	]);
}
