/**
 * Broker tests: the host process that serves a sandboxed omp must answer all
 * three grant modes with sandbox view paths and never expose a creds-dir path.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBroker, parseBrokerArgs, type BrokerHandle } from "../broker";
import { request } from "./grant-probe";

const BASE = {
	name: "MyProject Agent",
	email: "12345678+myproject-agent@users.noreply.github.com",
	token: "github_pat_brokertoken",
	humanName: "TomGrozev",
	humanNoreply: "1491414+TomGrozev@users.noreply.github.com",
	signingKey: "ABCDEF1234567890",
};

let credsDir: string;
let viewDir: string;
let socketDir: string;
let broker: BrokerHandle | null;

beforeEach(() => {
	credsDir = mkdtempSync(join(tmpdir(), "gbi-broker-creds-"));
	viewDir = mkdtempSync(join(tmpdir(), "gbi-broker-view-"));
	socketDir = mkdtempSync(join(tmpdir(), "gbi-broker-sock-"));
	broker = null;
});

afterEach(() => {
	broker?.stop();
	broker = null;
	rmSync(credsDir, { recursive: true, force: true });
	rmSync(viewDir, { recursive: true, force: true });
	rmSync(socketDir, { recursive: true, force: true });
});

/** A config with humanName/noreply and signingKey needs no subprocess at all. */
function writeConfig(overrides: Record<string, unknown> = {}): void {
	writeFileSync(join(credsDir, "config.json"), JSON.stringify({ ...BASE, ...overrides }));
}

async function startBroker(): Promise<BrokerHandle> {
	// The fake spawn throws if called: this config must not need git or gpg.
	const handle = await createBroker({
		socket: join(socketDir, "grant.sock"),
		credsDir,
		viewDir,
		spawn: async () => {
			throw new Error("unexpected subprocess");
		},
	});
	broker = handle;
	return handle;
}

function configPairs(env: Record<string, string>): Array<[string, string]> {
	const count = Number(env.GIT_CONFIG_COUNT);
	return Array.from({ length: count }, (_, i) => [
		env[`GIT_CONFIG_KEY_${i}`] as string,
		env[`GIT_CONFIG_VALUE_${i}`] as string,
	]);
}

function assertNoCredsDirPath(env: Record<string, string>): void {
	for (const value of Object.values(env)) {
		expect(value.includes(credsDir)).toBe(false);
	}
}

describe("broker", () => {
	test("binds a 0600 socket and answers read with view-dir paths", async () => {
		writeConfig();
		const handle = await startBroker();
		expect(statSync(handle.socketPath).mode & 0o777).toBe(0o600);

		const reply = await request(handle.socketPath, "GET read");
		expect(reply.ok).toBe(true);
		const env = reply.env as Record<string, string>;
		expect(env.GH_TOKEN).toBe(BASE.token);
		expect(env.GIT_AUTHOR_NAME).toBe(BASE.name);
		expect(env.GIT_CONFIG_GLOBAL).toBe(join(viewDir, "deny-gitconfig"));
		expect(env.GNUPGHOME).toBe(join(viewDir, "gnupg"));
		expect(configPairs(env)).toContainEqual(["core.hooksPath", join(viewDir, "hooks")]);
		assertNoCredsDirPath(env);
	});

	test("answers write with host-installed hooks and view-dir signing paths", async () => {
		writeConfig();
		const handle = await startBroker();

		const reply = await request(handle.socketPath, "GET write");
		expect(reply.ok).toBe(true);
		const env = reply.env as Record<string, string>;
		expect(configPairs(env)).toContainEqual(["user.signingkey", BASE.signingKey]);
		expect(configPairs(env)).toContainEqual(["core.hooksPath", join(viewDir, "hooks")]);
		// Signing uses the keyring that carries the forwarded agent socket; the
		// plain gnupg dir stays public-only for `gpg -K` and verification.
		expect(env.GNUPGHOME).toBe(join(viewDir, "gnupg-sign"));
		// The hooks themselves live on the host, where the wrapper binds them from.
		expect(existsSync(join(credsDir, "hooks", "prepare-commit-msg"))).toBe(true);
		expect(existsSync(join(credsDir, "hooks", "commit-msg"))).toBe(true);
		assertNoCredsDirPath(env);
	});

	test("answers native with a no-PAT commit env using view paths", async () => {
		writeConfig();
		const handle = await startBroker();

		const reply = await request(handle.socketPath, "GET native");
		expect(reply.ok).toBe(true);
		const env = reply.env as Record<string, string>;
		expect(env.GIT_BOT_NATIVE).toBe("1");
		expect(env.GH_TOKEN).toBeUndefined();
		expect(env.GNUPGHOME).toBe(join(viewDir, "gnupg-sign"));
		expect(configPairs(env)).toContainEqual(["core.hooksPath", join(viewDir, "hooks")]);
		assertNoCredsDirPath(env);
	});

	test("re-reads config.json so a rotated token applies without a restart", async () => {
		writeConfig();
		const handle = await startBroker();
		const first = await request(handle.socketPath, "GET read");
		expect((first.env as Record<string, string>).GH_TOKEN).toBe(BASE.token);

		// A different length changes the size stamp even if mtime repeats.
		writeConfig({ token: "github_pat_brokertoken_rotated" });
		const second = await request(handle.socketPath, "GET read");
		expect((second.env as Record<string, string>).GH_TOKEN).toBe("github_pat_brokertoken_rotated");
	});

	test("refuses every mode when config.json is absent", async () => {
		const handle = await startBroker();
		for (const mode of ["read", "write", "native"] as const) {
			const reply = await request(handle.socketPath, `GET ${mode}`);
			expect(reply.ok).toBe(false);
			expect(String(reply.reason)).toContain("bot credentials absent");
		}
	});
});

describe("broker args", () => {
	test("parses the three required flags", () => {
		expect(
			parseBrokerArgs(["--socket", "/tmp/g.sock", "--creds-dir", "/creds", "--view-dir", "/run/gbi"]),
		).toEqual({ socket: "/tmp/g.sock", credsDir: "/creds", viewDir: "/run/gbi" });
	});

	test("a missing flag is a launch error", () => {
		expect(() => parseBrokerArgs(["--socket", "/tmp/g.sock"])).toThrow("--creds-dir");
	});
});
