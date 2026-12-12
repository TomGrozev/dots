/**
 * `commit_as_me` boundary tests. These run the REAL tool against REAL temp git
 * repositories (no git stub): the whole point is that the approved commit is
 * authored and committed by the HUMAN identity, signed with the human's own
 * key, and gated by a dialog the agent cannot answer.
 *
 * The human env passed to the tool isolates git from the developer's real global
 * config (HOME / GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM redirected) and gives the
 * human a passphrase-less signing key in an isolated keyring. The test repo sets
 * `commit.gpgsign=false` in its OWN local config: the tool must still SIGN every
 * commit (`-S`), because a config-level false must never leave this commit
 * unsigned.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext, ExtensionFormDialogResult } from "@oh-my-pi/pi-coding-agent";
import { installCommitAsMe, type CommitAsMeDetails, type CommitAsMeHookApi } from "../lib/commit-as-me";
import { FakeExtensionAPI, makeFakeUi } from "./fake-extension-api";

const HUMAN_NAME = "Human Dev";
const HUMAN_EMAIL = "human@example.com";
const HUMAN_LABEL = `${HUMAN_NAME} <${HUMAN_EMAIL}>`;
/** The select/fallback labels; Cancel is the default cursor row. */
const CANCEL = "Cancel: do not commit";
const APPROVE = `Commit as ${HUMAN_LABEL}`;

let root: string;
let repo: string;
let home: string;
let humanEnv: Record<string, string>;
/** The human's passphrase-less signing key fingerprint (in the isolated keyring). */
let humanKey: string;
/** The human keyring; a SHORT /tmp path, because gpg-agent's socket lives inside it. */
let keyring: string;

/** Run git in the temp repo under the isolated human env. */
function git(args: string[]): { code: number; out: string; err: string } {
	const proc = Bun.spawnSync(["git", "-C", repo, ...args], {
		env: humanEnv,
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: proc.exitCode ?? 1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Commit fields from HEAD, NUL-separated. */
function headFields(): { authorName: string; authorEmail: string; committerName: string; body: string } {
	const { out } = git(["log", "-1", "--format=%an%x00%ae%x00%cn%x00%B"]);
	const [authorName, authorEmail, committerName, body] = out.split("\0");
	return { authorName: authorName!, authorEmail: authorEmail!, committerName: committerName!, body: body ?? "" };
}

function commitCount(): number {
	const { out } = git(["rev-list", "--count", "HEAD"]);
	return out.trim() === "" ? 0 : Number(out.trim());
}

/** Basenames of `commit-as-me-*.txt` message files currently in the OS tmpdir. */
function tempMessageFiles(): Set<string> {
	return new Set(readdirSync(tmpdir()).filter(name => name.startsWith("commit-as-me-") && name.endsWith(".txt")));
}

function stage(file: string, content: string): void {
	writeFileSync(join(repo, file), content);
	expect(git(["add", file]).code).toBe(0);
}

/** Build the registered tool from the fake api (real schema, real execute). */
function makeTool(): {
	api: FakeExtensionAPI;
	tool: { execute: (...args: unknown[]) => Promise<{ content?: unknown; details?: unknown }> };
} {
	const api = new FakeExtensionAPI();
	installCommitAsMe(api as unknown as CommitAsMeHookApi, { humanEnv });
	const tool = api.tools["commit_as_me"];
	if (!tool) throw new Error("commit_as_me was not registered");
	return { api, tool: tool as unknown as { execute: (...args: unknown[]) => Promise<{ details?: unknown }> } };
}

/** Run gpg against an isolated home; the keyring must never be the real one. */
function gpg(gnupg: string, args: string[]): { code: number; out: string; err: string } {
	const proc = Bun.spawnSync(["gpg", "--homedir", gnupg, "--batch", "--yes", ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: proc.exitCode ?? 1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Generate a passphrase-less key in `gnupg` and return its fingerprint. */
function makeSigningKey(gnupg: string): string {
	const created = gpg(gnupg, [
		"--pinentry-mode",
		"loopback",
		"--passphrase",
		"",
		"--quick-generate-key",
		HUMAN_LABEL,
		"default",
		"default",
		"never",
	]);
	if (created.code !== 0) throw new Error(`gpg keygen failed: ${created.err}`);
	const listed = gpg(gnupg, ["--with-colons", "--list-secret-keys"]);
	const fingerprint = listed.out
		.split("\n")
		.find(line => line.startsWith("fpr:"))
		?.split(":")[9];
	if (!fingerprint) throw new Error(`no fingerprint in: ${listed.out}`);
	return fingerprint;
}

beforeAll(() => {
	// Generated once per run: keygen is not per-test work.
	keyring = mkdtempSync(join("/tmp", "cas-key-"));
	mkdirSync(join(keyring, "gnupg"), { recursive: true, mode: 0o700 });
	humanKey = makeSigningKey(join(keyring, "gnupg"));
}, 30_000);

afterAll(() => {
	// The keyring's gpg-agent outlives gpg; kill it so repeated runs do not leak one.
	Bun.spawnSync(["gpgconf", "--kill", "gpg-agent"], {
		env: { ...process.env, GNUPGHOME: join(keyring, "gnupg") },
	});
	rmSync(keyring, { recursive: true, force: true });
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "cas-commit-as-me-"));
	repo = join(root, "repo");
	home = join(root, "home");
	mkdirSync(home, { recursive: true });
	// The tool runs git via PATH. Put the system git first: a running omp
	// instance may have prepended its own wrapper to the inherited PATH.
	const systemPath = `/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ""}`;
	const gitBin = Bun.which("git", { PATH: systemPath }) ?? "/usr/bin/git";
	const realPath = `${dirname(gitBin)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
	// Start from the developer's env minus every GIT_* override (and GNUPGHOME):
	// an omp session exports GIT_AUTHOR_*/GIT_COMMITTER_*/GIT_CONFIG_* that would
	// beat this repo's local config and hide what the tool actually does.
	const baseEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "GNUPGHOME" && key !== "SSH_AUTH_SOCK" && !key.startsWith("GIT_")) {
			baseEnv[key] = value;
		}
	}
	humanEnv = {
		...baseEnv,
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		PATH: realPath,
		GNUPGHOME: join(keyring, "gnupg"),
	};

	expect(Bun.spawnSync(["git", "init", "-q", repo], { env: humanEnv }).exitCode).toBe(0);
	expect(git(["config", "user.name", HUMAN_NAME]).code).toBe(0);
	expect(git(["config", "user.email", HUMAN_EMAIL]).code).toBe(0);
	expect(git(["config", "user.signingkey", humanKey]).code).toBe(0);
	// Repo-local `commit.gpgsign=false`: the tool must override it and sign.
	expect(git(["config", "commit.gpgsign", "false"]).code).toBe(0);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("commit_as_me", () => {
	test("approved: commits as the human, signed, message unchanged", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool();
		const ui = makeFakeUi({ selects: [APPROVE] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message: "feat: add a file" }, undefined, undefined, ctx);
		const details = result.details as CommitAsMeDetails;
		expect(details.subject).toBe("feat: add a file");
		expect(details.hash).toMatch(/^[0-9a-f]{7,}$/);
		expect((result.content as { text: string }[])[0]!.text).toContain("(committed as you)");

		const head = headFields();
		expect(head.authorName).toBe(HUMAN_NAME);
		expect(head.authorEmail).toBe(HUMAN_EMAIL);
		expect(head.committerName).toBe(HUMAN_NAME);
		expect(head.body).toContain("feat: add a file");
		// %G? = G (good signature): the repo-local commit.gpgsign=false was
		// overridden by the tool's forced -S.
		expect(git(["log", "-1", "--format=%G?"]).out.trim()).toBe("G");

		// The gate names the human identity, and Cancel is the default cursor
		// position, so a stray Enter can never approve.
		expect(ui.selectCalls.length).toBe(1);
		const call = ui.selectCalls[0]!;
		expect(call.title).toContain("COMMIT AS YOURSELF");
		expect(call.dialogOptions?.initialIndex).toBe(0);
		const labels = call.options.map(o => (typeof o === "string" ? o : o.label));
		expect(labels).toEqual([CANCEL, APPROVE]);
		const approve = call.options[1] as { description: string };
		expect(approve.description).toContain(HUMAN_NAME);
		expect(approve.description).toContain("GPG");
		expect(approve.description).toContain("a.txt");
		expect(approve.description).toContain("feat: add a file");
		expect(ui.notifications.some(n => n.type === "warning" && n.message.includes(HUMAN_NAME))).toBe(true);
	});

	test("a trailer line in the message is committed verbatim", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool();
		const ctx = makeFakeUi({ selects: [APPROVE] }).ctx({ cwd: repo }) as ExtensionContext;

		await tool.execute("call-1", { message: "fix: thing\n\nAcked-by: Someone <s@e.test>" }, undefined, undefined, ctx);

		const head = headFields();
		expect(head.body).toContain("Acked-by: Someone <s@e.test>");
		expect(head.body.split("Acked-by:").length - 1).toBe(1);
	});

	test("no usable signing key: fails closed, nothing committed", async () => {
		stage("a.txt", "hello\n");
		git(["config", "--unset", "user.signingkey"]);
		const emptyRing = mkdtempSync(join("/tmp", "cas-empty-"));
		humanEnv.GNUPGHOME = emptyRing;
		const { tool } = makeTool();
		const ctx = makeFakeUi({ selects: [APPROVE] }).ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: cannot sign" }, undefined, undefined, ctx)).rejects.toThrow(
			/gpg|sign/i,
		);
		expect(commitCount()).toBe(0);
		rmSync(emptyRing, { recursive: true, force: true });
	});

	test("declined: nothing committed, and the message file is left for the human", async () => {
		stage("a.txt", "hello\n");
		const before = tempMessageFiles();
		const { tool } = makeTool();
		// An exhausted select queue (and Esc) resolves undefined, which declines.
		const ctx = makeFakeUi({ selects: [] }).ctx({ cwd: repo }) as ExtensionContext;

		const error = await tool
			.execute("call-1", { message: "feat: declined" }, undefined, undefined, ctx)
			.then(() => null)
			.catch((err: unknown) => err as Error);
		expect(error).toBeInstanceOf(Error);
		const match = /git commit -F (\S+)/.exec(error?.message ?? "");
		expect(match).not.toBeNull();
		const file = match?.[1] as string;
		expect(existsSync(file)).toBe(true);
		expect(commitCount()).toBe(0);
		// Every file this test left behind is a decline artifact, not a leak.
		for (const name of tempMessageFiles()) if (!before.has(name)) rmSync(join(tmpdir(), name), { force: true });
	});

	test("no interactive UI: refuses without prompting", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool();
		const ui = makeFakeUi({ selects: [APPROVE] });
		const ctx = ui.ctx({ cwd: repo, hasUI: false }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: headless" }, undefined, undefined, ctx)).rejects.toThrow(
			/interactive terminal/,
		);
		expect(ui.selectCalls).toHaveLength(0);
		expect(commitCount()).toBe(0);
	});

	test("nothing staged: refuses before the dialog", async () => {
		const { tool } = makeTool();
		const ui = makeFakeUi({ selects: [APPROVE] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: empty" }, undefined, undefined, ctx)).rejects.toThrow(
			/nothing staged/,
		);
		expect(ui.selectCalls).toHaveLength(0);
	});

	test("form host: Cancel is checked by default, approving commits", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool();
		const ui = makeFakeUi({ forms: [{ data: { commit_as: "human" } } as ExtensionFormDialogResult] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await tool.execute("call-1", { message: "feat: via form <unsafe> & co" }, undefined, undefined, ctx);

		expect(ui.formCalls).toHaveLength(1);
		const html = ui.formCalls[0]!.html;
		expect(html).toContain('value="cancel" checked');
		expect(html).toContain('value="human"');
		// The message is escaped, never interpolated raw into the form.
		expect(html).toContain("&lt;unsafe&gt; &amp; co");
		expect(html).not.toContain("<unsafe>");
		expect(headFields().body).toContain("feat: via form <unsafe> & co");
		expect(commitCount()).toBe(1);
	});

	test("form host: an unrecognized submit value declines", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool();
		const ui = makeFakeUi({ forms: [{ data: { commit_as: "something-else" } } as ExtensionFormDialogResult] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: odd" }, undefined, undefined, ctx)).rejects.toThrow(
			/User declined/,
		);
		expect(commitCount()).toBe(0);
		for (const name of tempMessageFiles()) rmSync(join(tmpdir(), name), { force: true });
	});
});
