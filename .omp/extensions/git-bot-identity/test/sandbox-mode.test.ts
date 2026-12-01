/**
 * Sandbox-mode extension tests: inside OMP_SANDBOX=1 the extension must never
 * read the creds dir, start an in-process grant server, or write there. It
 * installs its shim under /tmp and asks the host broker for every grant.
 *
 * The tests inject `{ sandbox: true, grantSock }` instead of mutating
 * process.env, so they stay deterministic in a host or sandboxed shell.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefault } from "../index";
import { installSetup } from "../lib/setup";
import { SANDBOX_SHIM_BASE, SANDBOX_VIEW_DIR } from "../lib/sandbox";
import { FakeExtensionAPI } from "./fake-extension-api";

let credsDir: string;
let socketDir: string;
let shimDir: string | null;

beforeEach(() => {
	credsDir = mkdtempSync(join(tmpdir(), "gbi-sandbox-creds-"));
	socketDir = mkdtempSync(join(tmpdir(), "gbi-sandbox-sock-"));
	shimDir = null;
});

afterEach(() => {
	if (shimDir !== null) rmSync(shimDir, { recursive: true, force: true });
	rmSync(credsDir, { recursive: true, force: true });
	rmSync(socketDir, { recursive: true, force: true });
});

describe("sandbox bind", () => {
	test("skips config reading, creds-dir writes and the in-process server", async () => {
		// A readable config here must be ignored: the sandbox does not read it.
		writeFileSync(
			join(credsDir, "config.json"),
			JSON.stringify({
				name: "MyProject Agent",
				email: "bot@example.test",
				token: "github_pat_sandboxtoken",
				signingKey: "FPR",
			}),
		);
		const grantSock = join(socketDir, "missing.sock");

		const bind = await createDefault({ credsDir, sandbox: true, grantSock });
		const shimPath = (bind.neutralEnv.PATH as string).split(":")[0] as string;
		expect(shimPath.startsWith(`${SANDBOX_SHIM_BASE}/shim-`)).toBe(true);
		shimDir = shimPath;

		// The overlay points at wrapper view paths, never the creds dir.
		expect(bind.neutralEnv.GIT_CONFIG_GLOBAL).toBe(join(SANDBOX_VIEW_DIR, "deny-gitconfig"));
		expect(bind.neutralEnv.GNUPGHOME).toBe(join(SANDBOX_VIEW_DIR, "gnupg"));
		expect(bind.neutralEnv.GBI_GRANT_SOCK).toBe(grantSock);
		for (const value of Object.values(bind.neutralEnv)) expect(value.includes(credsDir)).toBe(false);

		// Shim installed under /tmp, not the creds dir.
		expect(existsSync(join(shimPath, "git"))).toBe(true);
		expect(existsSync(join(shimPath, "gh"))).toBe(true);

		// Nothing was written or swept in the creds dir; config.json is the only entry.
		expect(readdirSync(credsDir)).toEqual(["config.json"]);

		// Identity comes from the broker, not config.json: the broker is absent.
		expect(await bind.getBot()).toBeNull();
		const write = await bind.resolveBotWriteEnv();
		expect(write.ok).toBe(false);
		if (!write.ok) expect(write.reason).toContain("unreachable");
		const native = await bind.resolveBotCommitEnv();
		expect(native.ok).toBe(false);
		if (!native.ok) expect(native.reason).toContain("unreachable");
	});

	test("asks the broker for an identity grant, then write and native over GBI_GRANT_SOCK", async () => {
		const socket = join(socketDir, "grant.sock");
		const seen: string[] = [];
		const server = Bun.listen({
			unix: socket,
			socket: {
				data(client, chunk) {
					const line = chunk.toString().trim();
					seen.push(line);
					const mode = line.split(" ")[1];
					const env: Record<string, string> = { GIT_AUTHOR_NAME: "Bot", GIT_AUTHOR_EMAIL: "bot@example.test" };
					if (mode !== "read") env.GIT_BOT_NATIVE = "1";
					client.end(`${JSON.stringify({ ok: true, env })}\n`);
				},
			},
		});

		const bind = await createDefault({ credsDir, sandbox: true, grantSock: socket });
		const shimPath = (bind.neutralEnv.PATH as string).split(":")[0] as string;
		shimDir = shimPath;

		try {
			expect(await bind.getBot()).toEqual({ name: "Bot", email: "bot@example.test" });
			const write = await bind.resolveBotWriteEnv();
			expect(write.ok).toBe(true);
			const native = await bind.resolveBotCommitEnv();
			expect(native.ok).toBe(true);
			expect(seen).toEqual(["GET identity", "GET write", "GET native"]);
			expect(readdirSync(credsDir)).toEqual([]);
		} finally {
			server.stop(true);
		}
	});

	test("the setup command refuses inside the sandbox", async () => {
		const api = new FakeExtensionAPI();
		installSetup(api, {
			credsDir,
			spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
			sandbox: true,
		});
		const messages: string[] = [];
		const ctx = { ui: { notify: (message: string) => messages.push(message) } };
		await api.runCommand("git-bot-setup", "", ctx as never);
		expect(messages).toHaveLength(1);
		expect(messages[0]).toContain("Run it on the host (OMP_NO_SANDBOX=1)");
	});
});
