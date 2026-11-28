# Git Bot Identity Extension

Provides a secure, isolated bot identity for Git and GitHub operations within the Oh My Pi harness using a block-by-default credential model.

- **Bot Identity**: Operates as a dedicated GitHub account for write actions.
- **Human Co-author**: Automatically adds `Co-authored-by` trailers to bot commits.
- **Fail-closed**: Write operations are blocked by default; the shim classifies commands and requests credentials from a background grant server when valid agent credentials are configured.

## Why an Extension
This is an OMP extension, utilizing the runtime `ExtensionAPI` for auto-discovery from `.omp/extensions/`.

## Setup

### Interactive setup (recommended)

The extension provides an interactive wizard to automate identity and key provisioning, accessible via the `/git-bot-setup` command. If no configuration exists on launch, the extension shows a non-blocking notification prompting you to run this command. A notification is used instead of a dialog to avoid blocking other extension interfaces and to prevent triggering the 30s handler timeout.

**The Wizard Flow:**

1. **PAT entry** — Prompts for the agent account PAT. Use a **classic** PAT with the `repo` scope — a fine-grained token cannot write to a repo owned by a different personal account, even as a collaborator (see [Personal Access Token](#2-personal-access-token-pat) below). *Note: the token is visible while typing in this version; the dialog clears on submit.* Masked entry is a planned follow-up.
2. **Authentication (hard gate)** — Validates the PAT via `gh api user`. Failure to authenticate aborts the setup.
3. **Identity derivation** — Derives `name` and `email` (`{id}+{login}@users.noreply.github.com`) from the GitHub account, allowing manual overrides for both.
4. **Signing key provisioning** — Offers three options:
   - **Generate a new key**: Creates a fresh passphrase-less key in the isolated bot keyring.
   - **Import from a file**: Imports an armored, passphrase-less secret key from a provided path. This is already file-based — the path is recorded as `signingKeyFile` and no storage question is asked. Absolute and `~`-prefixed paths are both accepted; a leading `~` is expanded against the bot host's home directory by the extension (gpg itself never expands it).
   - **Keyring selection**: Lists secret keys from your primary GPG keyring, exports the chosen key, and imports it into the isolated bot keyring.
5. **Signing smoke test (hard gate)** — Signs a throwaway payload with the resolved key. Failure aborts the setup.
6. **Storage destination** — After the smoke test, for "Generate a new key" and "Keyring selection" the wizard asks where the secret should live:
   - **Save to a file** (portable): writes the armored secret to `~/.config/git-bot-identity/signing-key.asc` (0600) and records `signingKeyFile`. The same key can be provisioned on other hosts / CI / Coder workspaces by copying the file contents (e.g. into Coder secrets) — one key and one GitHub-registered public key everywhere, instead of a new key per host.
   - **Keep in the keyring only** (local): the secret never leaves the isolated keyring and no extra secret file sits on disk — but nothing is migratable; a new host means generating a new key and registering its public half on GitHub again.
7. **GitHub registration (soft)** — Attempts to register the public key on the GitHub account via API. If this fails, the wizard prints the armored public key and a link to **Settings > Keys** for manual paste. Never blocks the setup.
8. **Persistence** — Writes `~/.config/git-bot-identity/config.json` with mode 0600, recording exactly one of `signingKey` or `signingKeyFile`.

Re-running `/git-bot-setup` while configured allows targeted reconfiguration of the PAT, signing key, or derived identity, plus one conversion action: **Export current signing key to a file** converts an existing keyring-only key to the file form (`signing-key.asc` + `signingKeyFile`) without regenerating it. It is the same key, so the public half already registered on GitHub stays valid and no re-registration happens.

---

### Manual setup (alternative)

For advanced cases or multi-host deployments, you can configure the bot identity manually. The wizard above automates these steps.

#### 1. GitHub Account


Create a dedicated GitHub account to serve as the agent's identity.

#### 2. Personal Access Token (PAT)

**Use a classic PAT, not a fine-grained one.** The agent is a *separate* GitHub account
(a collaborator), and the repositories it writes to are typically owned by *you* (a personal
account), not by the agent. A fine-grained PAT is scoped to a single resource owner and, for a
personal-account owner, can only reach repositories owned by the token's own account — it
**cannot** act on a repo owned by a different personal account even when the agent is a
collaborator. So a fine-grained `contents:write` token authenticates and reads fine but is
denied write repo-wide (a `403 Permission … denied`). Classic PATs carry the account's full
collaborator access and are not owner-scoped, so they work here.

Generate a **classic** PAT on the agent account:

- **Scope**: `repo` — required. This grants push/pull to repositories the agent collaborates
  on. `repo` is coarse (it covers every repo the account can reach), but the agent account is
  itself the security boundary: it is a dedicated identity, separate from yours, added only to
  the repositories it should touch. Scope its *collaborator membership*, and give the token
  enough to do its job.
- **Scope**: `workflow` — add only if the agent will push commits that modify files under
  `.github/workflows/`; GitHub rejects such pushes without it. Skip it otherwise.
- Everything else (`admin:*`, `delete_repo`, `write:packages`, gists, etc.) — leave off.

> **When a fine-grained PAT *does* work:** only if the repo is owned by the agent account, or
> is owned by an organization that has enabled fine-grained tokens and where the agent is a
> member. In those cases use **Contents: Read and write** (+ **Workflows: R/W** for workflow
> file changes, **Pull requests: R/W** for PR automation). For the common "my repo, agent is a
> collaborator" setup, this path is unavailable — use the classic `repo` token above.

#### 3. GPG Key

Bot commits are signed with a GPG key whose UID email MUST equal `config.email`, so the signature matches the committer and GitHub shows the **Verified** badge. Register the key's **public** half once in the agent account's **Settings > SSH and GPG keys**. There are three ways to provision the private half; pick one.

**Recommended (multi-host): provision one key, mount it everywhere.** Generate a single passphrase-less key once, export its secret half to a file, and mount that file on every host (e.g. a Coder secret). Point `signingKeyFile` at it; the extension imports it into its isolated keyring on first write. You register **one** public key on GitHub, not one per host.

```bash
# Once, anywhere:
gpg --batch --pinentry-mode loopback --passphrase '' \
  --quick-generate-key 'git-bot-identity <id+login@users.noreply.github.com>' rsa2048 sign never
gpg --export-secret-keys --armor <key-id> > bot-signing-key.asc   # mount this file on each host
gpg --export --armor <key-id>                                     # register this on the agent account
```

Then set `signingKeyFile` to the mounted path (e.g. `/run/secrets/bot-signing-key.asc`). The key MUST be passphrase-less so signing never blocks on pinentry.

**Single-host: let the extension generate one.** With no `signingKeyFile`/`signingKey`, the extension generates a passphrase-less RSA-2048 sign-only key on first write. Export and register its public half once:

```bash
GNUPGHOME=~/.config/git-bot-identity/gnupg gpg --export --armor <key-id>
```

**Advanced: key already in the bot keyring.** If the isolated keyring (`~/.config/git-bot-identity/gnupg/`) is provisioned out of band, set `signingKey` to its key-id and the extension signs with it as-is.

#### 4. Configuration

Create `~/.config/git-bot-identity/config.json`:

| Key | Required | Meaning |
| :--- | :--- | :--- |
| `name` | Yes | Author display name |
| `email` | Yes | Agent account commit email (e.g. `id+login@users.noreply.github.com`). MUST match the GPG key UID for Verified attribution. |
| `token` | Yes | Agent Personal Access Token (PAT) |
| `humanName` | No | Name for co-author trailer; falls back to `git config user.name` |
| `humanNoreply` | No | Email for co-author trailer; falls back to `git config user.email` |
| `signingKey` | No | GPG key-id already present in the bot keyring; used as-is. |
| `signingKeyFile` | No | Path to an armored, passphrase-less secret key to import into the bot keyring. The multi-host path: one key mounted on every host, one public key on GitHub. Takes precedence over generation. |

## Enforcement Model

The extension employs a block-by-default credential model. Security is derived from removing credentials at the process level, not merely by classifying commands.

- **Neutralization at Load**: At extension load, the `omp` process environment is neutralized. Every child process—including the bash tool, the eval kernel, and task-subagent shells—is born without GitHub-reaching credentials. This is achieved by:
  - Removing the SSH agent (`SSH_AUTH_SOCK`).
  - Overriding `GH_TOKEN`, `GITHUB_TOKEN`, and `GH_ENTERPRISE_TOKEN` with an invalid sentinel to defeat the macOS keyring and force `gh` to fail closed.
  - Disabling interactive prompts (`GIT_TERMINAL_PROMPT=0`) and SSH transport (`GIT_SSH_COMMAND=false`).
  - Redirecting `GIT_CONFIG_GLOBAL` to a dedicated, credential-less deny configuration.
  - Prefixing `PATH` with a directory containing guidance shims for `git` and `gh`.
  - **Inheritance Filtering**: An `omp` process started from an agent shell does not inherit the neutral overlay as its pristine environment. To prevent loops (where a shim's `REALBIN` points to itself), all shim directories (the per-process `shim-<id>` and the legacy shared `shim`) are filtered out of the pristine `PATH` snapshot. Overlay keys are also dropped if they match the neutralization values.
- **Dynamic Re-grant**: Credentials from `config.json` are re-granted via a per-process unix socket server (`<credsDir>/grant-<id>.sock`, 0600) whose path is exposed via `GBI_GRANT_SOCK`. `<id>` is `<pid>-<8 hex>`, generated once per process, not the bare pid: omp-sandbox runs omp under `--unshare-pid`, so every sandboxed omp is pid 2 and concurrent sessions sharing this directory would overwrite each other's socket and delete each other's shim dir. To avoid path collisions, each process installs its wrappers in a private directory: `<credsDir>/shim-<id>/`. On process exit, `SIGINT`, or `SIGTERM`, the process removes this directory and its associated socket. At startup, the extension sweeps the credentials directory: liveness is probed by connecting to each `grant-<id>.sock`, not by checking the pid, because a pid is only meaningful inside its own PID namespace (a sandboxed omp cannot see host pids and must not judge their sockets dead). A socket that refuses the connection is removed only once its mtime is older than a 5s grace, so a starting process is never swept; a `shim-<id>/` directory follows its own mtime on the same rule against its matching socket. This process's own entries are never removed, and the legacy shared `shim/` directory is removed only when no other live (probe-connected) grant socket remains.
- **Native commit path**: `/commit` and the eval `commit` namespace build commits in-process with gitoxide, so they never run `git` and the shim cannot see them. At load, and again before each turn, the extension writes the bot identity, signing config, bot hooks path, and no-PAT git config into the real process environment where gitoxide reads it. If the bot is unconfigured, an invalid author name makes that path fail closed instead of falling back to the human identity. Native commits run `commit-msg` but not `prepare-commit-msg`, so the bot installs both hooks.
- **Sandbox mode** (`OMP_SANDBOX=1`, set by `bin/omp-sandbox`): the creds dir is not mounted. A host-side broker (`broker.ts`, started per launch by the wrapper) holds `config.json`, the PAT and the bot secret key, and serves the same grant protocol (`GET read|write|native`) on a socket bound at `/run/gbi/grant.sock` (`GBI_GRANT_SOCK`). Returned env uses sandbox paths under `/run/gbi` (`hooks`, `deny-gitconfig`). Read grants set `GNUPGHOME=/run/gbi/gnupg`, a public-key-only keyring: `gpg -K` there lists no secret keys, and signature verification still works. Write/native grants set `GNUPGHOME=/run/gbi/gnupg-sign`, the same public keys plus the host bot gpg-agent's restricted extra socket bound where gpg dials its agent, so signing works but key material cannot be exported. In this mode the extension skips neutralization, the creds-dir sweep and the in-process grant server, installs shims under the sandbox-local `/tmp/gbi-shim`, and `/git-bot-setup` refuses (run it on the host with `OMP_NO_SANDBOX=1`). Outside the sandbox (devcontainer, agent-pod) nothing changes.


### Command classification

The shim classifies its own `argv` to determine the required grant level:

- **Local**: Subcommands that never contact a remote and never author a commit (`add`, `restore`, `switch`, `checkout`, `reset`, `mv`, `rm`, `init`, `clean`, `worktree`, `apply`, `update-index`, `read-tree`, `write-tree`, `gc`, `prune`, `maintenance`, `sparse-checkout`, `bisect`) run under the neutral env with no grant request. Commands that can reach a remote (`pull`, `clone`, `submodule`, `push`) or that need the bot identity and signing key (`commit`, `commit-tree`, annotated/signed `tag`) are write.
- **Read**: Allowlisted read subcommands (e.g. `git log`, `git show`, `gh pr view`, `gh repo list`) send `GET read` to the socket. `gh api` is read-only for GET requests without body/field flags. `-R/--repo` takes a value and is consumed as such.
- **Write**: All other commands—including commit-creating ones (`commit`, `merge`, `rebase`, `cherry-pick`, `revert`, `stash`, `am`, `notes`) and `gh` write verbs—send `GET write`.
- **Aliases**: Git aliases always fail closed (treated as write).
- **Limit**: Real git prepends its exec-path to `PATH` for hooks and `rebase --exec`; a bare nested `git` there runs real git under the neutral env with no credentials and fails closed.

- **Config reload**: `config.json` is re-statted on every `git`/`gh` call and re-read only when its mtime or size changed, so a config written by `/git-bot-setup`, a rotated token, or a hand edit takes effect on the next call — no omp restart. A deleted or unparseable config refuses (fail-closed, with the parse reason); an unchanged config is never re-read beyond the stat. The resolved signing-key id is cached per config version, so an unchanged config never re-runs `gpg --import`/`--list-secret-keys`.
- **Fail-Closed Behavior**: If a `read` request fails (e.g. server unreachable), the shim runs the real binary with the neutral environment. If a `write` request fails, the shim prints the server's reason (or "grant server unreachable at <sock>" if the socket is dead) and exits with code 1. The grant client uses a 5s timeout; the no-channel branch names the failing check.
- **Boundary Limits**: This model is not hermetic. It does not prevent code from fetching secrets via alternative means (e.g., direct macOS keychain access via other tools, hardcoded tokens, or raw HTTPS calls to the API). Only launch-level credential isolation closes these gaps.
## GPG Signing

Bot commits are signed with a bot-owned GPG key located in `~/.config/git-bot-identity/gnupg/`.

- **Isolation**: The extension sets `GNUPGHOME` to this directory, ensuring the human's primary keyring is never consulted.
- **Passphrase-less**: Keys are generated without passphrases to allow automated signing without pinentry.
- **Provisioning**: The signing key is resolved in precedence order — `signingKeyFile` (import one mounted secret key; multi-host) → `signingKey` (an id already in the bot keyring) → generate one on first write (single-host). `signingKeyFile` may be an absolute path or a `~`-prefixed path; a leading `~` is expanded by the extension against the bot host's home directory, since gpg itself never expands it.
- **Fail-closed**: If key generation or signing fails, the write operation is blocked.

## Security

- **Fail-closed Model**: Write-class calls are blocked if required credentials (`name`, `email`, `token`) are missing or invalid. Read-only calls proceed without credentials.
- **Strict Identity**: The bot identity is isolated and never falls back to the human identity for write actions.
- **Credential Storage**: The PAT is stored in plaintext in `config.json`. Masked entry and a secret-store backend are planned follow-ups.

## Commit Paths

The extension provides two ways to land a commit, chosen by ticket mode:
- **`hitl` / `ready-for-human` tickets and ad-hoc work** — the human is the author and committer, signing with their own GPG key (e.g. a YubiKey requiring PIN + touch), and the bot becomes the `Co-authored-by` trailer. The agent stages files and writes the conventional-commit message, then calls the **`commit_as_me`** tool — where the human can instead pick **Commit as the bot** to land it through the normal bot path. Staging with `git add` is a local operation and does not require bot credentials.
- **`afk` / `ready-for-agent` tickets** — the agent commits normally. Its `git` invocation goes through the guidance shim, which grants the bot credentials: the bot is the author and committer, signs with the bot's passphrase-less GPG key, and the human is recorded as a `Co-authored-by` trailer (injected by the bot-scoped `prepare-commit-msg` hook, or `commit-msg` on the native `/commit` path).

### `commit_as_me`

Agent-callable tool that commits the staged changes under the identity the human picks in the dialog. The gate prefers the HTML **form dialog** (`ui.formDialog`): one `<form>` with a radio group, a warning that approving commits AS THE HUMAN and signs with THEIR GPG key, the staged `git diff --cached --stat`, and the exact message. It offers four choices (two when no bot is configured):

1. Cancel: checked by default, so a bare Submit, Esc, or a dismissal declines.
2. Commit as me, with the bot Co-authored-by: appends `Co-authored-by: <bot name> <bot email>`; offered only when a bot is configured.
3. Commit as me, without a trailer: always offered; any bot trailer already in the message is stripped.
4. Commit as the bot: offered only when a bot is configured.

Only an exact radio value (`human-trailer`, `human`, or `bot` when configured) approves. The form's automatic free-text `Other` answer, an unknown value, a dismissal, or Esc all decline. **The dialog is the gate: the agent cannot answer it.** On hosts without `formDialog` the tool falls back to a `select` with the same choices in the same order, the cursor on Cancel (`initialIndex: 0`), and per-row descriptions naming the author, committer, and signing key with the staged stat and message.

The flow:

1. Verifies something is staged (`git diff --cached`); errors if not.
2. On a **human** choice, builds the final message (the with-trailer choice appends the bot trailer unless already present; the without-trailer choice strips it) and runs the **real** `git` (never the shim) with the human's pristine pre-neutralization environment: real `PATH`, the human's own git config and signing. It forces a signature with `-S`, so `commit.gpgsign=false` in **any** config scope (including a repo-local false) can never leave a commit-as-me commit unsigned; only an explicit command-line `--no-gpg-sign` would countermand it, and none is passed. The signing key and pinentry come from the human's own config/keyring, and it inherits stdin so a smart-card PIN/touch prompt keeps its terminal. With no usable signing key the commit fails closed (no unsigned fallback).
3. On **Commit as the bot**, commits the same staged changes through the extension's normal bot write path: bot author and committer, the bot's own GPG key, and the human as `Co-authored-by` (added by the bot commit hook). The bot self-trailer is stripped from the message first. The write-class env is resolved **in process** by the grant server's own resolver, never via the shim; if resolution fails (no/invalid config) the commit fails closed with the reason. The bot identity shown in the dialog is read from the live config on demand, so a config edited after the session started is reflected without a rebind.
4. Returns the new commit's short hash and subject, the identity that committed, and whether the bot trailer is present.

Failures are returned as tool errors with **no commit**: nothing staged, no UI available (headless/subagent), the human declined, or the bot path could not resolve credentials. On decline the error carries the exact command to run manually, e.g. `git commit -F <file>`, where `<file>` holds the final message with the bot trailer (the same message the with-trailer choice would commit).


## Development

### Commands

- **Test**: `bun test test/`
- **Typecheck**: `bunx tsc --noEmit -p tsconfig.json`

### File Map

- `index.ts`: Hook wiring and entry point.
- `lib/env.ts`: Environment variable assembly.
- `lib/grant-server.ts`: In-memory grant server for credential resolution.
- `lib/grant-client.ts`: Socket client used by the shim to request credentials.
- `lib/shim.ts`: The `git`/`gh` shim scripts.
- `lib/config.ts`: Credential and configuration discovery.
- `lib/commit-as-me.ts`: The human-identity `commit_as_me` tool.
- `lib/native-commit.ts`: Bot env for omp's in-process commit path.
- `lib/gpg.ts`: GPG key management and signing.
- `lib/setup.ts`: Interactive setup wizard and launch prompt.
