/**
 * Sandbox-mode bind: inside `OMP_SANDBOX=1` the wrapper owns credential
 * isolation and `$HOME/.config` is not writable, so the extension writes its
 * deny config and neutral GnuPG home on the per-run tmpfs instead.
 *
 * The tests inject `{ sandbox: true }` instead of mutating process.env, so they
 * stay deterministic in a host or sandboxed shell.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefault } from "../index";
import { SANDBOX_STATE_DIR, isSandboxMode } from "../lib/sandbox";

let stateDir: string;

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "cas-sandbox-"));
});

afterEach(() => {
	rmSync(stateDir, { recursive: true, force: true });
});

describe("sandbox mode", () => {
	test("isSandboxMode reads OMP_SANDBOX", () => {
		expect(isSandboxMode({ OMP_SANDBOX: "1" })).toBe(true);
		expect(isSandboxMode({ OMP_SANDBOX: "0" })).toBe(false);
		expect(isSandboxMode({})).toBe(false);
	});

	test("the default state dir is the sandbox tmpfs", () => {
		expect(SANDBOX_STATE_DIR.startsWith("/tmp/")).toBe(true);
	});

	test("a sandbox bind scaffolds its own scratch files and strips credentials", async () => {
		const bind = await createDefault({ stateDir, sandbox: true });

		expect(bind.neutralEnv.GIT_CONFIG_GLOBAL).toBe(join(stateDir, "deny-gitconfig"));
		expect(bind.neutralEnv.GNUPGHOME).toBe(join(stateDir, "gnupg"));
		expect(bind.neutralEnv.SSH_AUTH_SOCK).toBe("");
		expect(existsSync(join(stateDir, "deny-gitconfig"))).toBe(true);
		expect(existsSync(join(stateDir, "gnupg"))).toBe(true);
	});

	test("a sandbox bind leaves ssh to the sandbox's own config", async () => {
		const sandboxed = await createDefault({ stateDir, sandbox: true });
		const host = await createDefault({ stateDir, sandbox: false });

		expect("GIT_SSH_COMMAND" in sandboxed.neutralEnv).toBe(false);
		expect(host.neutralEnv.GIT_SSH_COMMAND).toBe("false");
	});
});
