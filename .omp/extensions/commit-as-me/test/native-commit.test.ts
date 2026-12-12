/**
 * The native commit guard: omp's in-process `/commit` and eval `commit` path
 * must fail closed, so an agent cannot create an unapproved commit.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vcsGitDiscover } from "@oh-my-pi/pi-natives";
import { applyNativeEnv, failClosedNativeEnv, installNativeCommitGuard } from "../lib/native-commit";
import { withEnv } from "./helpers";

let repoDir: string;

async function git(args: string[], cwd: string): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
	return stdout;
}

async function stage(repo: string, name: string): Promise<void> {
	writeFileSync(join(repo, name), `${name}\n`);
	await git(["add", name], repo);
}

/**
 * Every ambient GIT_ variable override (and GNUPGHOME), cleared for a test's
 * duration. The native path reads the process environment directly, and an omp
 * session exports GIT_AUTHOR/GIT_COMMITTER/GIT_CONFIG values that would beat the
 * repo-local config these tests rely on.
 */
function ambientGitEnv(): Record<string, undefined> {
	const pairs: Record<string, undefined> = {};
	for (const key of Object.keys(process.env)) {
		if (key === "GNUPGHOME" || key.startsWith("GIT_")) pairs[key] = undefined;
	}
	return pairs;
}

/** Clear the ambient git env from both the process env and the real libc env
 * (gitoxide reads the latter); both are restored afterwards. */
async function withCleanGitEnv(fn: () => Promise<void>): Promise<void> {
	const ambient = ambientGitEnv();
	await withEnv(ambient, async () => {
		const clearNative = applyNativeEnv(ambient);
		try {
			await fn();
		} finally {
			clearNative();
		}
	});
}

beforeEach(async () => {
	repoDir = mkdtempSync(join(tmpdir(), "cas-native-repo-"));
	await git(["init", "-q"], repoDir);
	await git(["config", "user.name", "Human Local"], repoDir);
	await git(["config", "user.email", "human@local.test"], repoDir);
	await git(["config", "commit.gpgsign", "false"], repoDir);
});

afterEach(() => {
	rmSync(repoDir, { recursive: true, force: true });
});

describe("fail-closed native commit env", () => {
	test("a native commit is refused and nothing lands", () =>
		withCleanGitEnv(async () => {
			const restore = applyNativeEnv(failClosedNativeEnv());
			try {
				await stage(repoDir, "one");
				const repo = vcsGitDiscover(repoDir);
				expect(repo).not.toBeNull();
				await expect(repo?.commitCreate("must fail", {})).rejects.toThrow(/must not contain/);
				expect(await git(["rev-list", "--all", "--count"], repoDir)).toBe("0\n");
			} finally {
				restore();
			}

			// The guard's vars are the only thing blocking the path: removing them
			// restores a plain human commit, which is what the restore above proves.
			await stage(repoDir, "two");
			const repo = vcsGitDiscover(repoDir);
			await repo?.commitCreate("human after restore", {});
			expect(await git(["log", "-1", "--format=%an <%ae>"], repoDir)).toBe("Human Local <human@local.test>\n");
		}));

	test("carries no GIT_CONFIG_COUNT, so the neutral hardening pairs survive", () => {
		expect(failClosedNativeEnv().GIT_CONFIG_COUNT).toBeUndefined();
		expect(Object.keys(failClosedNativeEnv()).sort()).toEqual([
			"GIT_AUTHOR_EMAIL",
			"GIT_AUTHOR_NAME",
			"GIT_COMMITTER_EMAIL",
			"GIT_COMMITTER_NAME",
		]);
	});

	test("install writes the guard and warns where to commit instead", () =>
		withCleanGitEnv(async () => {
			const guard = failClosedNativeEnv();
			const restore = applyNativeEnv(Object.fromEntries(Object.keys(guard).map(key => [key, undefined])));
			const warnings: string[] = [];
			const originalWarn = console.warn;
			console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
			try {
				installNativeCommitGuard();
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).toContain("commit_as_me");
				// The guard lands in the real environ, which is what gitoxide reads.
				await stage(repoDir, "guarded");
				const repo = vcsGitDiscover(repoDir);
				await expect(repo?.commitCreate("must fail", {})).rejects.toThrow(/must not contain/);
				expect(await git(["rev-list", "--all", "--count"], repoDir)).toBe("0\n");
			} finally {
				console.warn = originalWarn;
				restore();
			}
		}));
});
