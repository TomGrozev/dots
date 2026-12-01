/**
 * `commit_as_me` boundary tests. These run the REAL tool against REAL temp git
 * repositories (no git stub): the whole point is that the approved commit is
 * authored/committed by the HUMAN identity, signed/config'd by the human's own
 * environment, with the BOT only as a `Co-authored-by` trailer.
 *
 * The human env passed to the tool isolates git from the developer's real global
 * config (HOME / GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM redirected) and gives the
 * human a passphrase-less signing key in an isolated keyring. The test repo sets
 * `commit.gpgsign=false` in its OWN local config — the tool must still SIGN every
 * commit (`-S`), because a config-level false must never leave a commit-as-me
 * commit unsigned.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { installCommitAsMe, type CommitAsMeDetails, type CommitAsMeHookApi } from "../lib/commit-as-me";
import { buildBotEnv, installCoauthorHook, type BotEnvConfig } from "../lib/env";
import { ensureBotKey } from "../lib/gpg";
import type { GrantDecision } from "../lib/grant-server";
import { FakeExtensionAPI, makeFakeUi } from "./fake-extension-api";

const BOT = { name: "MyProject Agent", email: "12345678+myproject-agent@users.noreply.github.com" };
const TRAILER = `Co-authored-by: ${BOT.name} <${BOT.email}>`;

const HUMAN_NAME = "Human Dev";
const HUMAN_EMAIL = "human@example.com";
const HUMAN_LABEL = `${HUMAN_NAME} <${HUMAN_EMAIL}>`;
/** The select/fallback labels; Cancel is the default cursor row. */
const CANCEL = "Cancel — do not commit";
const WITH_TRAILER = `Commit as ${HUMAN_LABEL} — with the bot Co-authored-by`;
const WITHOUT_TRAILER = `Commit as ${HUMAN_LABEL} — without a trailer`;
/** The exact label the human picks to switch to the bot at the dialog. */
const BOT_CHOICE = `Commit as the bot ${BOT.name} <${BOT.email}>`;

let root: string;
let repo: string;
let home: string;
let humanEnv: Record<string, string>;
/** The human's passphrase-less signing key fingerprint (in the isolated keyring). */
let humanKey: string;

/** Run git in the temp repo under the isolated human env. */
function git(args: string[]): { code: number; out: string; err: string } {
	const proc = Bun.spawnSync(["git", "-C", repo, ...args], {
		env: humanEnv,
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Commit fields from HEAD, NUL-separated. */
function headFields(): { authorName: string; authorEmail: string; committerName: string; committerEmail: string; subject: string; body: string } {
	const { out } = git(["log", "-1", "--format=%an%x00%ae%x00%cn%x00%ce%x00%s%x00%B"]);
	const [authorName, authorEmail, committerName, committerEmail, subject, body] = out.split("\0");
	return { authorName: authorName!, authorEmail: authorEmail!, committerName: committerName!, committerEmail: committerEmail!, subject: subject ?? "", body: body ?? "" };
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

/**
 * A realistic bot write-class env (bot author/committer + the bot-scoped hook
 * that adds the human trailer), built with the production builders so the test
 * exercises the same env shape the grant resolver hands the shim. No signing
 * key: like the real path with a signing-less bot, the repo's local
 * `commit.gpgsign=false` leaves the commit unsigned.
 */
function makeBotWriteEnv(): Record<string, string> {
	const base: BotEnvConfig = {
		name: BOT.name,
		email: BOT.email,
		token: "github_pat_test_token",
		humanName: HUMAN_NAME,
		humanNoreply: HUMAN_EMAIL,
	};
	installCoauthorHook(base);
	return { ...buildBotEnv(base), PATH: humanEnv.PATH! };
}

/** Refusal by default — human-path tests never trigger the bot resolver. */
const REFUSE_BOT: () => Promise<GrantDecision> = async () => ({
	ok: false,
	reason: "git-bot-identity: write blocked — the agent has no usable GitHub credentials.",
});

/** Build the registered tool from the fake api (real schema, real execute). */
function makeTool(
	bot: typeof BOT | null,
	resolveBotWriteEnv: () => Promise<GrantDecision> = REFUSE_BOT,
): { api: FakeExtensionAPI; tool: { execute: (...args: unknown[]) => Promise<{ content?: unknown; details?: unknown }> } } {
	const api = new FakeExtensionAPI();
	installCommitAsMe(api as unknown as CommitAsMeHookApi, { getBot: async () => bot, humanEnv, resolveBotWriteEnv });
	const tool = api.tools["commit_as_me"];
	if (!tool) throw new Error("commit_as_me was not registered");
	return { api, tool: tool as unknown as { execute: (...args: unknown[]) => Promise<{ details?: unknown }> } };
}

/**
 * The human's passphrase-less signing key lives in a keyring at a SHORT path:
 * gpg-agent puts its unix socket inside GNUPGHOME, and macOS's per-process
 * tmpdir (used for `root`) is long enough to overflow the socket path limit —
 * the agent then fails to start ("can't connect to the gpg-agent"). Generated
 * once per run (keygen is not per-test work) and shared by every test.
 */
let keyring: string;

beforeAll(async () => {
	keyring = mkdtempSync(join("/tmp", "gbi-key-"));
	humanKey = (await ensureBotKey(keyring, HUMAN_EMAIL)).keyId;
}, 30_000);

afterAll(() => {
	// The keyring's gpg-agent outlives gpg; kill it so repeated runs don't leak one.
	Bun.spawnSync(["gpgconf", "--kill", "gpg-agent"], { env: { ...process.env, GNUPGHOME: join(keyring, "gnupg") } });
	rmSync(keyring, { recursive: true, force: true });
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "gbi-commit-as-me-"));
	repo = join(root, "repo");
	home = join(root, "home");
	mkdirSync(home, { recursive: true });
	// The tool runs git via PATH; strip every shim dir (present on the
	// omp-inherited PATH, under both `${credsDir}/shim-<id>` and
	// `/tmp/gbi-shim/shim-<id>`) so the REAL git runs, exactly as the pristine
	// pre-neutralization PATH does in production.
	const realPath =
		(process.env.PATH ?? "/usr/bin:/bin")
			.split(":")
			.filter(entry => entry !== "" && !/^shim(-[\w-]+)?$/.test(entry.split("/").pop() ?? ""))
			.join(":") || "/usr/bin:/bin";
	// Start from the developer's env minus every GIT_* override (and GNUPGHOME):
	// an omp bot session exports GIT_AUTHOR_*/GIT_COMMITTER_*/GIT_CONFIG_* that
	// would beat this repo's local config and hide what the tool actually does.
	const baseEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "GNUPGHOME" && !key.startsWith("GIT_")) baseEnv[key] = value;
	}
	humanEnv = {
		...baseEnv,
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		PATH: realPath,
	};

	expect(Bun.spawnSync(["git", "init", "-q", repo], { env: humanEnv }).exitCode).toBe(0);
	expect(git(["config", "user.name", HUMAN_NAME]).code).toBe(0);
	expect(git(["config", "user.email", HUMAN_EMAIL]).code).toBe(0);
	// The human's own signing key, in the shared isolated keyring, so the tool's
	// forced `-S` can actually sign.
	humanEnv.GNUPGHOME = join(keyring, "gnupg");
	expect(git(["config", "user.signingkey", humanKey]).code).toBe(0);
	// Repo-local `commit.gpgsign=false` — the tool must override it and sign.
	expect(git(["config", "commit.gpgsign", "false"]).code).toBe(0);
	// Redirect the bot scaffold (gitconfig + co-author hook) away from the real
	// ~/.config path; makeBotWriteEnv reads this at execute time.
	process.env.GIT_BOT_CONFIG_DIR = join(root, "botconfig");
});

afterEach(() => {
	delete process.env.GIT_BOT_CONFIG_DIR;
	rmSync(root, { recursive: true, force: true });
});

describe("commit_as_me", () => {
	test("approved: commits as the human identity with the bot trailer appended", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [WITH_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message: "feat: add a file" }, undefined, undefined, ctx);
		const details = result.details as CommitAsMeDetails;
		expect(details.identity).toBe("human");
		expect(details.withBotTrailer).toBe(true);
		expect(details.subject).toBe("feat: add a file");
		expect(details.hash).toMatch(/^[0-9a-f]{7,}$/);
		expect((result.content as { text: string }[])[0]!.text).toContain("(committed as the human, with the bot trailer)");

		const head = headFields();
		expect(head.authorName).toBe(HUMAN_NAME);
		expect(head.authorEmail).toBe(HUMAN_EMAIL);
		expect(head.committerName).toBe(HUMAN_NAME);
		expect(head.committerEmail).toBe(HUMAN_EMAIL);
		expect(head.subject).toBe("feat: add a file");
		expect(head.body).toContain(TRAILER);
		expect(head.body.split(TRAILER).length - 1).toBe(1);

		// The gate is a select that names the human identity; Cancel is the
		// default cursor position, so a stray Enter can never approve.
		expect(ui.selectCalls.length).toBe(1);
		const call = ui.selectCalls[0]!;
		expect(call.title).toContain("COMMIT AS YOURSELF");
		expect(call.dialogOptions?.initialIndex).toBe(0);
		const labels = call.options.map(o => (typeof o === "string" ? o : o.label));
		expect(labels).toEqual([CANCEL, WITH_TRAILER, WITHOUT_TRAILER, BOT_CHOICE]);
		// The approve row states who authors/signs AND shows the staged stat and
		// the final (trailered) message.
		const approve = call.options[1] as { description: string };
		expect(approve.description).toContain(HUMAN_NAME);
		expect(approve.description).toContain(HUMAN_EMAIL);
		expect(approve.description).toContain("GPG");
		expect(approve.description).toContain("a.txt");
		expect(approve.description).toContain(TRAILER);
		expect(approve.description).toContain("feat: add a file");
		// A warning toast also names the human identity.
		expect(ui.notifications.some(n => n.type === "warning" && n.message.includes(HUMAN_NAME))).toBe(true);
	});

	test("without a trailer: commits as the human with no Co-authored-by, even when the message carried one", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [WITHOUT_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message: `feat: no trailer\n\n${TRAILER}` }, undefined, undefined, ctx);

		const details = result.details as CommitAsMeDetails;
		expect(details.identity).toBe("human");
		expect(details.withBotTrailer).toBe(false);
		expect((result.content as { text: string }[])[0]!.text).toContain("(committed as the human, without a trailer)");
		const head = headFields();
		expect(head.authorName).toBe(HUMAN_NAME);
		expect(head.body).not.toContain("Co-authored-by:");
		expect(head.body).toContain("feat: no trailer");
	});

	test("repo-local commit.gpgsign=false does not stop signing: the tool forces -S", async () => {
		// The repo's own config says false (see beforeEach); the human's global
		// config is /dev/null. A commit-as-me commit must still be signed.
		expect(git(["config", "commit.gpgsign"]).out.trim()).toBe("false");
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [WITH_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await tool.execute("call-1", { message: "feat: signed anyway" }, undefined, undefined, ctx);

		// %G? = G (good signature) once the keyring holds the signing key.
		expect(git(["log", "-1", "--format=%G?"]).out.trim()).toBe("G");
	});

	test("no usable signing key: fails closed, nothing committed", async () => {
		stage("a.txt", "hello\n");
		// Point at an empty keyring and drop the explicit key: `-S` has nothing
		// to sign with, so the tool must refuse rather than land an unsigned commit.
		git(["config", "--unset", "user.signingkey"]);
		const emptyRing = mkdtempSync(join("/tmp", "gbi-empty-"));
		humanEnv.GNUPGHOME = emptyRing;
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [WITH_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: cannot sign" }, undefined, undefined, ctx)).rejects.toThrow(
			/gpg|sign/i,
		);
		expect(commitCount()).toBe(0);
		rmSync(emptyRing, { recursive: true, force: true });
	});

	test("message that already carries the bot trailer: not duplicated", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [WITH_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await tool.execute("call-1", { message: `fix: thing\n\n${TRAILER}` }, undefined, undefined, ctx);

		const head = headFields();
		expect(head.body).toContain(TRAILER);
		expect(head.body.split(TRAILER).length - 1).toBe(1);
	});

	test("no bot config: offers only Cancel + human-without-trailer, commits with no trailer", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(null);
		const ui = makeFakeUi({ selects: [WITHOUT_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message: "chore: untrailered" }, undefined, undefined, ctx);

		const head = headFields();
		expect(head.body).not.toContain("Co-authored-by:");
		expect(head.authorName).toBe(HUMAN_NAME);
		const details = result.details as CommitAsMeDetails;
		expect(details.identity).toBe("human");
		expect(details.withBotTrailer).toBe(false);
		// Without a configured bot the select offers only Cancel + the
		// without-trailer row: a bot row could only refuse, and a with-trailer
		// row would have no bot to credit.
		const labels = ui.selectCalls[0]!.options.map(o => (typeof o === "string" ? o : o.label));
		expect(labels).toEqual([CANCEL, WITHOUT_TRAILER]);
	});

	test("bot choice: commits as the bot, no bot self-trailer, human trailer added by the bot hook", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT, async () => ({ ok: true, env: makeBotWriteEnv() }));
		const ui = makeFakeUi({ selects: [BOT_CHOICE] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		// The agent's message even carries the bot trailer (as the human path
		// would append); the bot path must strip it rather than credit itself.
		const result = await tool.execute("call-1", { message: `feat: via bot\n\n${TRAILER}` }, undefined, undefined, ctx);

		const botDetails = result.details as CommitAsMeDetails;
		expect(botDetails.identity).toBe("bot");
		expect(botDetails.withBotTrailer).toBe(false);
		expect((result.content as { text: string }[])[0]!.text).toContain("(committed as the bot)");
		const head = headFields();
		expect(head.authorName).toBe(BOT.name);
		expect(head.authorEmail).toBe(BOT.email);
		expect(head.committerName).toBe(BOT.name);
		expect(head.committerEmail).toBe(BOT.email);
		expect(head.body).not.toContain(TRAILER);
		expect(head.body).toContain(`Co-authored-by: ${HUMAN_NAME} <${HUMAN_EMAIL}>`);

		// The gate offers Cancel, both human variants, and the bot, in that order.
		const labels = ui.selectCalls[0]!.options.map(o => (typeof o === "string" ? o : o.label));
		expect(labels).toEqual([CANCEL, WITH_TRAILER, WITHOUT_TRAILER, BOT_CHOICE]);
		expect(ui.selectCalls[0]!.dialogOptions?.initialIndex).toBe(0);
	});

	test("bot choice with missing creds: fails closed, nothing committed", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT); // default resolver refuses
		const ui = makeFakeUi({ selects: [BOT_CHOICE] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: nope" }, undefined, undefined, ctx)).rejects.toThrow(
			/cannot commit as the bot/,
		);
		expect(commitCount()).toBe(0);
	});

	test("nothing staged: errors and does not commit", async () => {
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi();
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: nope" }, undefined, undefined, ctx)).rejects.toThrow(/nothing staged/);
		expect(commitCount()).toBe(0);
		expect(ui.selectCalls.length).toBe(0);
	});

	test("cancel choice: errors with the git commit -F command and a temp file holding the message", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [CANCEL] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		let error: Error | undefined;
		try {
			await tool.execute("call-1", { message: "feat: declined" }, undefined, undefined, ctx);
		} catch (err) {
			error = err as Error;
		}
		expect(error).toBeDefined();
		expect(error!.message).toContain("User declined commit_as_me");
		expect(error!.message).toContain("git commit -F ");

		const path = /git commit -F (\S+)/.exec(error!.message)?.[1];
		expect(path).toBeDefined();
		expect(existsSync(path!)).toBe(true);
		const written = readFileSync(path!, "utf8");
		expect(written).toContain("feat: declined");
		expect(written).toContain(TRAILER);
		rmSync(path!, { force: true });

		// No commit was created.
		expect(commitCount()).toBe(0);
	});

	test("escape/undefined from the select: declines without committing", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [undefined] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: escaped" }, undefined, undefined, ctx)).rejects.toThrow(
			/User declined commit_as_me/,
		);
		expect(commitCount()).toBe(0);
	});

	test("default cursor sits on Cancel: an accidental Enter cannot approve", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		// Simulate a bare Enter: the selector returns its default (Cancel) row.
		const ui = makeFakeUi({ selects: [CANCEL] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: oops" }, undefined, undefined, ctx)).rejects.toThrow(
			/User declined commit_as_me/,
		);
		expect(ui.selectCalls[0]!.dialogOptions?.initialIndex).toBe(0);
		const labels = ui.selectCalls[0]!.options.map(o => (typeof o === "string" ? o : o.label));
		expect(labels.indexOf(CANCEL)).toBe(0);
		expect(commitCount()).toBe(0);
	});

	test("no UI available (headless/subagent): errors without prompting or committing", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi();
		const ctx = ui.ctx({ cwd: repo, hasUI: false, mode: "print" }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: no ui" }, undefined, undefined, ctx)).rejects.toThrow(/no UI/);
		expect(commitCount()).toBe(0);
		expect(ui.selectCalls.length).toBe(0);
	});

	test("failed commit: the temp message file is cleaned up, not leaked", async () => {
		stage("a.txt", "hello\n");

		// Force `git commit` to fail while `diff --cached`/`config` still work, by
		// putting a shim earlier on PATH that intercepts only the `commit`
		// subcommand and defers everything else to the real git.
		const basePath = humanEnv.PATH;
		if (basePath === undefined) throw new Error("test setup: humanEnv.PATH is unset");
		const realGit = Bun.which("git", { PATH: basePath });
		if (!realGit) throw new Error("real git not found on PATH");
		const bin = join(root, "fakebin");
		mkdirSync(bin, { recursive: true });
		const shim = join(bin, "git");
		writeFileSync(shim, `#!/bin/sh\nif [ "$1" = "commit" ]; then\n\techo "fatal: simulated commit failure" >&2\n\texit 1\nfi\nexec "${realGit}" "$@"\n`);
		chmodSync(shim, 0o755);
		humanEnv.PATH = `${bin}:${basePath}`;

		const before = tempMessageFiles();
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ selects: [WITH_TRAILER] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		await expect(tool.execute("call-1", { message: "feat: will fail" }, undefined, undefined, ctx)).rejects.toThrow(
			/simulated commit failure/,
		);
		expect(commitCount()).toBe(0);

		const leaked = [...tempMessageFiles()].filter(name => !before.has(name));
		expect(leaked).toEqual([]);
	});

	test("form dialog is preferred: one form, escaped message, with-trailer choice commits exactly one trailer", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const message = "feat: form\n\nbody with <tag> & stuff";
		const ui = makeFakeUi({ forms: [{ data: { commit_as: "human-trailer" } }] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message }, undefined, undefined, ctx);

		// The form surface wins: one form, no select.
		expect(ui.formCalls.length).toBe(1);
		expect(ui.selectCalls.length).toBe(0);
		const html = ui.formCalls[0]!.html;
		expect(html).toContain("<form");
		expect(html).toContain('name="commit_as" value="cancel" checked');
		expect(html).toContain('value="human-trailer"');
		expect(html).toContain('value="human"');
		expect(html).toContain('value="bot"');
		expect(html).toContain(`Commit as the bot — ${BOT.name} &lt;${BOT.email}&gt; signs, and you are Co-authored-by`);
		expect(html).toContain(`${HUMAN_NAME} &lt;${HUMAN_EMAIL}&gt;`);
		expect(html).toContain("YOUR GPG key");
		// Every interpolation is HTML-escaped, and the message <pre> is exact.
		const escaped = `${message}\n`.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
		expect(html).toContain(`<pre>${escaped}</pre>`);
		expect(html).not.toContain("<tag>");
		expect(html).toContain("a.txt");

		const details = result.details as CommitAsMeDetails;
		expect(details.identity).toBe("human");
		expect(details.withBotTrailer).toBe(true);
		expect((result.content as { text: string }[])[0]!.text).toContain("(committed as the human, with the bot trailer)");
		const head = headFields();
		expect(head.authorName).toBe(HUMAN_NAME);
		expect(head.body).toContain(TRAILER);
		expect(head.body.split(TRAILER).length - 1).toBe(1);
	});

	test("form without-trailer choice: no bot trailer even when the supplied message carried one", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const ui = makeFakeUi({ forms: [{ data: { commit_as: "human" } }] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute(
			"call-1",
			{ message: `feat: no trailer\n\n${TRAILER}` },
			undefined,
			undefined,
			ctx,
		);

		// The form previews the base (stripped) message.
		expect(ui.formCalls[0]!.html).not.toContain(TRAILER);
		const details = result.details as CommitAsMeDetails;
		expect(details.identity).toBe("human");
		expect(details.withBotTrailer).toBe(false);
		expect((result.content as { text: string }[])[0]!.text).toContain("(committed as the human, without a trailer)");
		const head = headFields();
		expect(head.body).not.toContain("Co-authored-by:");
		expect(head.body).toContain("feat: no trailer");
	});

	test("form cancel, dismissal, and unknown values all decline without committing", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT);
		const answers: ({ data: Record<string, string | string[]> } | undefined)[] = [
			{ data: { commit_as: "cancel" } },
			{ data: { commit_as: "Commit as me, please" } },
			{ data: { commit_as: ["human"] } },
			undefined,
		];

		for (const form of answers) {
			const ui = makeFakeUi({ forms: [form] });
			const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

			let error: Error | undefined;
			try {
				await tool.execute("call-1", { message: "feat: declined" }, undefined, undefined, ctx);
			} catch (err) {
				error = err as Error;
			}
			expect(error).toBeDefined();
			expect(error!.message).toContain("User declined commit_as_me");
			expect(error!.message).toContain("git commit -F ");
			// Cancel still hands back the with-trailer message, as before.
			const path = /git commit -F (\S+)/.exec(error!.message)?.[1];
			expect(path).toBeDefined();
			expect(readFileSync(path!, "utf8")).toContain(TRAILER);
			rmSync(path!, { force: true });
			expect(ui.selectCalls.length).toBe(0);
		}

		expect(commitCount()).toBe(0);
	});

	test("form without bot config: no bot or with-trailer rows, commits with no trailer", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(null);
		const ui = makeFakeUi({ forms: [{ data: { commit_as: "human" } }] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message: "chore: form no bot" }, undefined, undefined, ctx);

		const html = ui.formCalls[0]!.html;
		expect(html).not.toContain('value="bot"');
		expect(html).not.toContain('value="human-trailer"');
		expect(html).not.toContain("Co-authored-by");
		const head = headFields();
		expect(head.body).not.toContain("Co-authored-by:");
		expect((result.details as CommitAsMeDetails).withBotTrailer).toBe(false);
	});

	test("form bot choice: commits as the bot with the human trailer", async () => {
		stage("a.txt", "hello\n");
		const { tool } = makeTool(BOT, async () => ({ ok: true, env: makeBotWriteEnv() }));
		const ui = makeFakeUi({ forms: [{ data: { commit_as: "bot" } }] });
		const ctx = ui.ctx({ cwd: repo }) as ExtensionContext;

		const result = await tool.execute("call-1", { message: `feat: bot form\n\n${TRAILER}` }, undefined, undefined, ctx);

		const details = result.details as CommitAsMeDetails;
		expect(details.identity).toBe("bot");
		expect(details.withBotTrailer).toBe(false);
		const head = headFields();
		expect(head.authorName).toBe(BOT.name);
		expect(head.body).not.toContain(TRAILER);
		expect(head.body).toContain(`Co-authored-by: ${HUMAN_NAME} <${HUMAN_EMAIL}>`);
	});
});
