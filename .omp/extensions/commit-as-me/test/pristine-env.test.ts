/**
 * The pristine-env snapshot and the human env handed to `commit_as_me`.
 *
 * Root cause covered here: `createDefault` used to snapshot `process.env` on
 * every bind. After the FIRST bind the default export overwrote `process.env`
 * with the neutral overlay (GIT_CONFIG_GLOBAL to the deny gitconfig), so a
 * SECOND bind in the same process (subagent, new session) took the overlay for
 * pristine and handed `commit_as_me` a credential-less git config.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefault } from "../index";
import { failClosedNativeEnv } from "../lib/native-commit";
import { NO_CREDS_SENTINEL } from "../lib/neutralize";

/** Same registry key the extension uses to hold its process-wide snapshot. */
const PRISTINE_ENV_KEY = Symbol.for("omp.commit-as-me.pristine-env");

let stateDir: string;
let envBackup: Record<string, string | undefined>;

/** Drop the process-wide snapshot so the next bind captures this test's env. */
function resetSnapshot(): void {
	delete (globalThis as unknown as Record<symbol, unknown>)[PRISTINE_ENV_KEY];
}

beforeEach(() => {
	envBackup = { ...process.env };
	stateDir = mkdtempSync(join(tmpdir(), "cas-pristine-"));
	resetSnapshot();
	// Ambient omp-neutralized values would make the assertions below test the
	// inherited overlay instead of the snapshot.
	delete process.env.GIT_CONFIG_GLOBAL;
	delete process.env.GIT_CONFIG_NOSYSTEM;
	delete process.env.GNUPGHOME;
	delete process.env.SSH_AUTH_SOCK;
	delete process.env.GH_TOKEN;
});

afterEach(() => {
	resetSnapshot();
	// Restore process.env wholesale: these tests emulate the default export's
	// `Object.assign(process.env, neutralEnv)`.
	for (const key of Object.keys(process.env)) {
		if (envBackup[key] === undefined) delete process.env[key];
	}
	for (const [key, value] of Object.entries(envBackup)) {
		if (value !== undefined) process.env[key] = value;
	}
	rmSync(stateDir, { recursive: true, force: true });
});

describe("pristine env across binds", () => {
	test("a second bind still hands commit_as_me the pre-overlay env", async () => {
		const path = process.env.PATH as string;

		// Bind #1, then the production default export's neutralization.
		const bind1 = await createDefault({ stateDir });
		Object.assign(process.env, bind1.neutralEnv);
		delete process.env.SSH_AUTH_SOCK;
		expect(process.env.GIT_CONFIG_GLOBAL).toBe(join(stateDir, "deny-gitconfig"));

		// Bind #2 in the same process: the human env must come from the snapshot,
		// not from the overlay installed above.
		const bind2 = await createDefault({ stateDir });
		expect(bind2.neutralEnv.GIT_CONFIG_GLOBAL).toBe(join(stateDir, "deny-gitconfig"));
		expect(bind2.humanEnv.GIT_CONFIG_GLOBAL).toBeUndefined();
		expect(bind2.humanEnv.GIT_CONFIG_NOSYSTEM).toBeUndefined();
		expect(bind2.humanEnv.GNUPGHOME).toBeUndefined();
		expect(bind2.humanEnv.GH_TOKEN).toBeUndefined();
		expect(bind2.humanEnv.PATH).toBe(path);
	});

	test("a value the human set survives the overlay filter", async () => {
		process.env.GH_TOKEN = "ghp_human_owned";
		process.env.SSH_AUTH_SOCK = "/run/user/1000/gpg-agent.sock";
		resetSnapshot();

		const bind = await createDefault({ stateDir });

		expect(bind.neutralEnv.GH_TOKEN).toBe(NO_CREDS_SENTINEL);
		expect(bind.humanEnv.GH_TOKEN).toBe("ghp_human_owned");
		expect(bind.humanEnv.SSH_AUTH_SOCK).toBe("/run/user/1000/gpg-agent.sock");
	});

	test("the fail-closed native identity is dropped from the human env", async () => {
		// A nested omp starts with the guard in its env (the parent wrote it
		// through libc), so `process.env` carries it here.
		const guard = failClosedNativeEnv();
		Object.assign(process.env, guard);
		resetSnapshot();

		const bind = await createDefault({ stateDir });
		expect(bind.humanEnv.GIT_AUTHOR_NAME).toBeUndefined();
		expect(bind.humanEnv.GIT_COMMITTER_EMAIL).toBeUndefined();
	});

	test("scaffolds the deny config and the neutral gpg home under the state dir", async () => {
		const bind = await createDefault({ stateDir });
		expect(existsSync(join(stateDir, "deny-gitconfig"))).toBe(true);
		expect(existsSync(join(stateDir, "gnupg"))).toBe(true);
		expect(bind.neutralEnv.GNUPGHOME).toBe(join(stateDir, "gnupg"));
	});
});
