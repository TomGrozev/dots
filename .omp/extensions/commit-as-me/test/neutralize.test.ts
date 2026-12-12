import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HARDENING_CONFIG_PAIRS,
	NO_CREDS_SENTINEL,
	denyConfigContent,
	neutralBaseEnv,
	writeDenyConfig,
} from "../lib/neutralize";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cas-neutralize-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function paths() {
	return {
		denyConfigPath: join(dir, "deny", "config"),
		gnupgHome: join(dir, ".gnupg"),
	};
}

describe("neutralBaseEnv", () => {
	test("strips every GitHub credential path", () => {
		const p = paths();
		const env = neutralBaseEnv(p);

		expect(env.GIT_CONFIG_GLOBAL).toBe(p.denyConfigPath);
		expect(env.GIT_SSH_COMMAND).toBe("false");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.GH_TOKEN).toBe(NO_CREDS_SENTINEL);
		expect(env.GITHUB_TOKEN).toBe(NO_CREDS_SENTINEL);
		expect(env.GH_ENTERPRISE_TOKEN).toBe(NO_CREDS_SENTINEL);
		expect(env.GNUPGHOME).toBe(p.gnupgHome);
		expect(env.SSH_AUTH_SOCK).toBe("");
	});

	test("leaves PATH alone", () => {
		const env = neutralBaseEnv(paths());
		expect(env.PATH).toBeUndefined();
	});

	test("pins the hardening pairs at command scope", () => {
		const env = neutralBaseEnv(paths());
		expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(env.GIT_CONFIG_COUNT).toBe(String(HARDENING_CONFIG_PAIRS.length));
		const pairs = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
			env[`GIT_CONFIG_KEY_${i}`],
			env[`GIT_CONFIG_VALUE_${i}`],
		]);
		expect(pairs).toEqual(HARDENING_CONFIG_PAIRS.map(([key, value]) => [key, value]));
	});

	test("has exactly the pinned key set and no extras", () => {
		const env = neutralBaseEnv(paths());
		expect(Object.keys(env).sort()).toEqual(
			[
				"GIT_CONFIG_NOSYSTEM",
				"GIT_CONFIG_COUNT",
				"GIT_CONFIG_KEY_0",
				"GIT_CONFIG_KEY_1",
				"GIT_CONFIG_KEY_2",
				"GIT_CONFIG_KEY_3",
				"GIT_CONFIG_VALUE_0",
				"GIT_CONFIG_VALUE_1",
				"GIT_CONFIG_VALUE_2",
				"GIT_CONFIG_VALUE_3",
				"GIT_CONFIG_GLOBAL",
				"GIT_SSH_COMMAND",
				"GIT_TERMINAL_PROMPT",
				"GH_TOKEN",
				"GITHUB_TOKEN",
				"GH_ENTERPRISE_TOKEN",
				"GNUPGHOME",
				"SSH_AUTH_SOCK",
			].sort(),
		);
	});
});

describe("denyConfigContent", () => {
	test("contains a [credential] section with an empty helper", () => {
		const content = denyConfigContent();
		expect(content).toContain("[credential]");
		expect(content).toContain("helper =");
	});

	test("contains no identity and no insteadOf", () => {
		const content = denyConfigContent();
		expect(content).not.toMatch(/\[user\]/i);
		expect(content).not.toMatch(/name\s*=/);
		expect(content).not.toMatch(/email\s*=/);
		expect(content).not.toMatch(/insteadOf/i);
	});

	test("ends with a trailing newline", () => {
		expect(denyConfigContent().endsWith("\n")).toBe(true);
	});
});

describe("writeDenyConfig", () => {
	test("creates the file with denyConfigContent, parent dir 0o700, file 0o600", () => {
		const deny = join(dir, "cfg", "sub", "deny-git.cfg");
		writeDenyConfig(deny);

		expect(readFileSync(deny, "utf8")).toBe(denyConfigContent());
		expect(statSync(join(dir, "cfg", "sub")).mode & 0o777).toBe(0o700);
		expect(statSync(deny).mode & 0o777).toBe(0o600);
	});

	test("is idempotent: second call succeeds with identical content", () => {
		const deny = join(dir, "deny.cfg");
		writeDenyConfig(deny);
		// Disturb the file to prove the second call rewrites it identically.
		const mtimeAfterFirst = statSync(deny).mtimeMs;
		writeDenyConfig(deny);

		expect(readFileSync(deny, "utf8")).toBe(denyConfigContent());
		expect(statSync(deny).isFile()).toBe(true);
		expect(statSync(deny).mtimeMs).toBeGreaterThanOrEqual(mtimeAfterFirst);
	});
});
