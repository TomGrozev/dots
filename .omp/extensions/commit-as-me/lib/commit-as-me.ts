/**
 * `commit_as_me`: the only commit path an agent has.
 *
 * The agent stages files and writes the message; this tool then shows the human
 * a confirmation dialog (the gate, since the agent cannot answer it). On
 * approval it runs the real `git` with the human's untouched environment, so
 * the human's own git identity and GPG signing (e.g. a YubiKey needing PIN and
 * touch) apply. The commit is forced signed with `-S`: a `commit.gpgsign=false`
 * in any config scope, repo-local included, must never leave this commit
 * unsigned. Only an explicit command-line `--no-gpg-sign` countermands `-S`,
 * and this tool never passes one.
 *
 * The dialog offers Cancel (the default) and "commit as me". There is no other
 * identity: the human is always author, committer and signer.
 *
 * Why the pristine env, not the neutralized one: at load the extension
 * neutralizes the omp process env (deny gitconfig, sentinel tokens, no SSH
 * agent). None of that may leak into a human commit, so every git call here
 * runs with the pre-neutralization snapshot (`deps.humanEnv`).
 *
 * The commit runs with `stdin: "inherit"` so the child shares omp's controlling
 * terminal; gpg-agent's pinentry opens `/dev/tty` itself, so a smart-card PIN
 * and touch prompt still works even though stdout/stderr are captured.
 */
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

interface CommitAsMeDeps {
	/** The human's pristine (pre-neutralization) environment: real PATH, the
	 * human's own git config/signing, no extension overlay. */
	humanEnv: Record<string, string>;
}

export interface CommitAsMeDetails {
	hash: string;
	subject: string;
}

/** Structural slice of `ExtensionAPI` this install needs (narrow for tests). */
export interface CommitAsMeHookApi {
	registerTool: ExtensionAPI["registerTool"];
	zod: ExtensionAPI["zod"];
}

interface GitRun {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Run the real `git` in `repo` with the human env. `interactive` inherits stdin
 * so a smart-card pinentry keeps its terminal.
 */
async function runGit(
	repo: string,
	args: string[],
	env: Record<string, string>,
	interactive = false,
): Promise<GitRun> {
	const proc = Bun.spawn(["git", ...args], {
		cwd: repo,
		env,
		stdin: interactive ? "inherit" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	return { code: await proc.exited, stdout, stderr };
}

/** Write the final message to a 0600 temp file git can read with `-F`. */
function writeMessageFile(message: string): string {
	const body = message.replace(/\s+$/, "");
	const file = join(tmpdir(), `commit-as-me-${randomUUID()}.txt`);
	writeFileSync(file, `${body}\n`, { mode: 0o600 });
	return file;
}

/**
 * Run `run` against a temp message file and always delete it, including when
 * the run throws or the commit exits non-zero, so a failed commit never leaks a
 * `commit-as-me-*.txt`.
 */
async function withMessageFile<T>(message: string, run: (file: string) => Promise<T>): Promise<T> {
	const file = writeMessageFile(message);
	try {
		return await run(file);
	} finally {
		rmSync(file, { force: true });
	}
}

/**
 * Read the human's configured git identity from the pristine env, so the gate
 * can name exactly whose name and signature the commit will carry.
 */
async function readHumanIdentity(repo: string, env: Record<string, string>): Promise<{ name: string; email: string }> {
	const name = (await runGit(repo, ["config", "user.name"], env)).stdout.trim();
	const email = (await runGit(repo, ["config", "user.email"], env)).stdout.trim();
	return { name: name || "(git user.name unset)", email: email || "(git user.email unset)" };
}

/** Read the just-created commit's short hash and subject. */
async function readHead(repo: string, env: Record<string, string>): Promise<CommitAsMeDetails> {
	const show = await runGit(repo, ["log", "-1", "--format=%h%n%s"], env);
	const [hash = "", subject = ""] = show.stdout.trimEnd().split("\n");
	return { hash, subject };
}

/** Escape an interpolated value for HTML text; the form parser decodes the entities. */
function escapeHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The preferred gate: one HTML `<form>` whose radio group the human submits.
 * Cancel is checked by default, so a bare Submit (or Esc, which resolves
 * `undefined`) declines. The message `<pre>` holds the escaped message
 * verbatim: no reflow, no indentation, no added newlines.
 */
function buildCommitForm(humanLabel: string, stat: string, message: string): string {
	return `<form method="dialog">
<p>⚠ Approving commits AS YOU (${escapeHtml(humanLabel)}): author and committer, signed with YOUR GPG key (e.g. a YubiKey PIN + touch).</p>
<fieldset>
<legend>Commit the staged changes as…</legend>
<label><input type="radio" name="commit_as" value="cancel" checked> Cancel: do not commit</label>
<label><input type="radio" name="commit_as" value="human"> Commit as me</label>
</fieldset>
<p>Staged changes:</p>
<pre>${escapeHtml(stat)}</pre>
<p>Commit message:</p>
<pre>${escapeHtml(message)}</pre>
</form>`;
}

/**
 * Core flow: verify a UI exists, verify something is staged, gate on the
 * human's explicit approval via a form dialog (or a select on hosts without
 * one), then commit as the human. Throws on every failure (the harness
 * surfaces it as a tool error) and never commits without approval.
 */
async function runCommitAsMe(
	params: { message: string; cwd?: string | undefined },
	ctx: ExtensionContext,
	deps: CommitAsMeDeps,
): Promise<CommitAsMeDetails> {
	// Only a human in the TUI can approve; headless/print/RPC and subagent
	// contexts have no dialog surface.
	if (!ctx.hasUI || ctx.mode !== "tui") {
		throw new Error(
			"commit_as_me needs an interactive terminal, but this session has no UI (headless or subagent). Run `git commit` yourself after staging.",
		);
	}

	const repo = params.cwd ?? ctx.cwd;
	const env = deps.humanEnv;

	// `git diff --cached --quiet`: exit 0 = nothing staged, 1 = staged changes,
	// anything else = git failed (e.g. not a repository).
	const staged = await runGit(repo, ["diff", "--cached", "--quiet"], env);
	if (staged.code === 0) {
		throw new Error(`commit_as_me: nothing staged in ${repo}; stage files first (git add).`);
	}
	if (staged.code !== 1) {
		throw new Error(`commit_as_me: git diff --cached failed: ${staged.stderr.trim() || staged.stdout.trim()}`);
	}

	const stat = (await runGit(repo, ["diff", "--cached", "--stat"], env)).stdout.trimEnd();
	const human = await readHumanIdentity(repo, env);
	const humanLabel = `${human.name} <${human.email}>`;
	const approveLabel = `Commit as ${humanLabel}`;
	const cancelLabel = "Cancel: do not commit";

	ctx.ui.notify(
		`commit_as_me: approving commits AS YOU (${humanLabel}), signed with YOUR GPG key (e.g. YubiKey PIN + touch).`,
		"warning",
	);

	// Prefer the HTML form surface; only its exact approve value commits. A
	// select fallback keeps the same rows on hosts without `formDialog`.
	let choice: string | undefined;
	if (typeof ctx.ui.formDialog === "function") {
		const result = await ctx.ui.formDialog(buildCommitForm(humanLabel, stat, params.message));
		// Esc/cancel resolves undefined and the form's free-text "Other" row
		// submits an arbitrary string. Both decline.
		const value = result?.data.commit_as;
		choice = value === "human" ? "human" : undefined;
	} else {
		// The cursor starts on Cancel, so a stray Enter (or Escape/undefined)
		// declines; committing requires deliberately choosing the approve row.
		const selected = await ctx.ui.select(
			"⚠  COMMIT AS YOURSELF: you are the author & signer",
			[
				{
					label: cancelLabel,
					description: "Nothing is committed. The agent hands you the exact git command to run yourself.",
				},
				{
					label: approveLabel,
					description: `Author + committer: ${humanLabel}\nSigned with YOUR GPG key, e.g. a YubiKey (PIN + touch)\n\nStaged changes:\n${stat}\n\nCommit message:\n${params.message}`,
				},
			],
			{ initialIndex: 0, selectionMarker: "radio" },
		);
		choice = selected === approveLabel ? "human" : undefined;
	}

	if (choice !== "human") {
		const messageFile = writeMessageFile(params.message);
		throw new Error(`User declined commit_as_me; give them the command to run: git commit -F ${messageFile}`);
	}

	// Real git, human env, interactive stdin for pinentry. `-S` forces a
	// signature, overriding `commit.gpgsign=false` in any config scope (a
	// repo-local false must not silently produce an unsigned commit); only an
	// explicit `--no-gpg-sign` would countermand it, and none is passed. The
	// signing key and pinentry come from the human's own config and keyring.
	const commit = await withMessageFile(params.message, file =>
		runGit(repo, ["commit", "-S", "-F", file], env, true),
	);
	if (commit.code !== 0) {
		throw new Error(commit.stderr.trim() || commit.stdout.trim() || `commit_as_me: git commit exited ${commit.code}`);
	}
	return await readHead(repo, env);
}

/**
 * Register the `commit_as_me` tool. Call at extension load. The confirm dialog
 * is the gate: the agent cannot answer it.
 */
export function installCommitAsMe(pi: CommitAsMeHookApi, deps: CommitAsMeDeps): void {
	const z = pi.zod;
	const schema = z.object({
		message: z.string().describe("Full commit message in conventional-commit format."),
		cwd: z.string().optional().describe("Repository directory; defaults to the session cwd."),
	});

	pi.registerTool({
		name: "commit_as_me",
		label: "Commit as me",
		description:
			"Commit the staged changes as the HUMAN user (author and committer, signed with the human's own GPG key). The confirmation dialog is the approval gate: it shows the staged changes and the message, and only commits when the human deliberately approves. On decline it returns a `git commit -F <file>` command to hand back to them. Stage the files and write the conventional-commit message first. Requires an interactive terminal (not available to subagents). This is the only commit path available to the agent: omp's built-in /commit and the eval commit helper are disabled.",
		parameters: schema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<CommitAsMeDetails>> {
			const details = await runCommitAsMe(params, ctx, deps);
			return {
				content: [{ type: "text", text: `${details.hash} ${details.subject} (committed as you)` }],
				details,
			};
		},
	});
}
