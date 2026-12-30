# Agent forges

One-time setup so agents open PRs on GitHub and Forgejo as their own identity. Both forges read one config directory: `~/.config/omp-agent/` (override with `OMP_AGENT_CONFIG_DIR`, mode 700). `bin/agent-forge-setup` creates everything described here.

## Config directory

Hosts and Coder workspaces use the same path and layout:

```
~/.config/omp-agent/
├── config.json                     # ids for both forges
├── github/
│   ├── token                       # classic PAT, one line, chmod 600
│   ├── signing-key.asc             # machine account's armored signing key
│   └── gnupg/                      # or its signing keyring directory
├── forgejo/
│   ├── ssh-key, ssh-key.pub        # agent SSH key
│   ├── known_hosts
│   ├── signing-key.asc             # agent signing key
│   ├── gnupg/                      # or its signing keyring directory
│   └── fj/forgejo-cli/keys.json    # fj login token
└── llm/                            # devcontainer only
    ├── neuralwatt-api-key          # NEURALWATT_API_KEY, one line
    └── anthropic-oauth-token       # ANTHROPIC_OAUTH_TOKEN, one line
```

Hosts read the provider keys from the login keyring. In a devcontainer
`bin/omp-sandbox` reads `llm/` when the caller's env lacks the key, so omp
gets it in sessions that never carry Coder env secrets, such as Rex panes.
With the keys stored only as these files, human shells no longer hold them.

A host may keep each forge's key as a `gnupg/` keyring directory. A Coder
workspace receives the same directory from Coder user secrets, with the armored
`signing-key.asc` per forge instead of keyring directories. `bin/omp-sandbox`
accepts either form: it copies a `gnupg/` directory into its temp keyring when
present, or imports the matching `signing-key.asc`.

The two forges keep separate signing keys because each key's UID carries that
account's own commit email and each key is already registered on its account.

### Coder workspace secrets

On a Coder workspace, store these files as Coder user secrets. Run these
commands once on the host that holds `~/.config/omp-agent/`, logged in to
Coder, then restart the workspace to pick up changes. Coder writes each file at
the same path in the workspace home and never deletes old secret files when you
update or remove one. The signing keys leave the host keyrings as armored
exports, so nothing extra is written to disk.

```sh
d=~/.config/omp-agent
put() { coder secret create "omp-agent-$1" --file "~/.config/omp-agent/$2"; }
put config        config.json                       < $d/config.json
put github-token  github/token                      < $d/github/token
put github-key    github/signing-key.asc            < <(gpg --homedir $d/github/gnupg --armor --export-secret-keys)
put forgejo-key   forgejo/signing-key.asc           < <(gpg --homedir $d/forgejo/gnupg --armor --export-secret-keys)
put forgejo-ssh   forgejo/ssh-key                   < $d/forgejo/ssh-key
put forgejo-hosts forgejo/known_hosts               < $d/forgejo/known_hosts
put forgejo-fj    forgejo/fj/forgejo-cli/keys.json  < $d/forgejo/fj/forgejo-cli/keys.json
put neuralwatt    llm/neuralwatt-api-key            < <(security find-generic-password -s neuralwatt-api-key -w)
put anthropic     llm/anthropic-oauth-token         < <(security find-generic-password -s anthropic-oauth-token -w)
```

Use `coder secret update omp-agent-<name>` with the same input after rotating a key.

`config.json` records who owns each identity. Angle brackets are placeholders, and `id` is a JSON number:

```json
{"human":{"name":"<your name>","email":"<your id>+<your user>@users.noreply.github.com"},
 "github":{"owner":"<your user>","user":"<agent-user>","id":<id>,
           "email":"<id>+<agent-user>@users.noreply.github.com","signingKey":"<16 hex characters>"},
 "forgejo":{"host":"<forgejo host>","user":"<agent-user>","email":"<agent email>"}}
```

A missing `github` or `forgejo` section disables that forge. No path or name is hardcoded in tools; everything comes from this file.

Tools that read it:

- `bin/omp-sandbox`: sets the commit identity for omp on hosts and devcontainers.
- `bin/repo-protect`: applies branch protection.

Forge detection: a remote URL whose host is `github.com` is GitHub; a host equal to `forgejo.host` is Forgejo (ssh runs on that same host); anything else is an error.

The commit email is `<id>+<user>@users.noreply.github.com`, which links the commits to the account. The wrapper copies or imports the keyring into a private temp dir so gpg can write there, and configures git to sign with the fingerprint of the key in that keyring.

`bin/omp-sandbox` is installed as `~/.local/bin/omp` on Linux and macOS hosts and in Coder devcontainers, running omp as the agent identity:

- **Linux host**: omp runs inside a bubblewrap sandbox, with the agent keyring copied/imported into the sandbox and the human keyring, SSH agent and `~/.config/gh` out of reach. The projects tree (`~/Projects`, `~/go`) is read-only; only the launch repo (plus `OMP_SANDBOX_RW` paths) is writable, and inside it the common git dir's `hooks/` and `config` are bound read-only. Agent state and the writable parts of `~/.omp/agent` (sessions, caches, databases, memory) stay writable while the rest (`config.yml`, `extensions/`, `skills/`, `rules/`) is read-only; toolchain caches are private under `~/.cache/omp-agent`.
- **macOS host**: macOS has no mount or user namespaces, so bubblewrap cannot run; the wrapper instead applies a Seatbelt profile through `/usr/bin/sandbox-exec` (deprecated by Apple, so the wrapper probes it and fails closed rather than running omp unsandboxed). The profile hides the home directory except allowlisted trees (agent state, toolchain caches, projects, and the dots checkout read-only), keeps the human keyring, `~/.ssh`, `~/.config/gh`, the Keychain, LaunchServices/Apple Events and the SSH agent out of reach, and denies writes outside allowlisted state/cache/project/temp paths. It uses the same per-launch agent environment as a devcontainer; omp itself stays Homebrew-managed.
- **Coder devcontainer**: the workspace's seccomp policy blocks user namespaces, so the wrapper does not use bubblewrap. It launches the omp process tree under a Landlock filesystem domain via `setpriv`: writes are confined to the launch repo, `OMP_SANDBOX_RW` paths, omp's writable state paths, `~/.cache/omp-agent`, `/tmp` and `/dev`, and other processes' environment and memory (`/proc/<pid>/environ`) are denied. Landlock adds rights only, so it cannot make `.git/config` or `hooks/` read-only inside the writable repo: the wrapper snapshots them before omp starts, detects any change after it exits and prompts to restore (restoring automatically when stdin is not a TTY). It does not isolate reads of anything the container user can read, network access, or process visibility. The per-launch agent environment (temp `GNUPGHOME`, generated `GIT_CONFIG_GLOBAL`, agent `GH_TOKEN`/gh config, `fj` shim) comes from `~/.config/omp-agent`, populated from Coder user secrets.
- **Agent pod**: an unattended Kelos pod runs headless omp with a baked identity and an image-owned toolchain, so it stays outside the wrapper; the wrapper fails closed to host behaviour when dots-mode reports a kind it does not sandbox.

The goal is credential isolation, not a full jail: no mode holds a key that could sign as the human. Missing or invalid config falls back to `omp-agent` with signing off, never the human identity.

`bin/ompweb-sandbox` (linked beside it as `~/.local/bin/ompweb-sandbox` and exported as `OMP_WEB_OMP_BIN` by `.zshenv`) routes ompweb's sessions through the same wrapper. ompweb does not run `omp` on PATH: it spawns its own fork build (`ompweb-omp`) and skips its own runner fetch when `OMP_WEB_OMP_BIN` is set, so the wrapper resolves that runner from the `Update omp` pointer or the pinned release and runs it through `omp-sandbox`.

In a devcontainer the interactive shell outside omp keeps the human identity. `coder ssh -A -G <workspace>` forwards the human's SSH agent and GPG for signing there; omp started through `omp-sandbox` still uses only the agent identity and does not see that forwarded agent.

## Setup

Run `bin/agent-forge-setup` on the machine that keeps the credentials, Linux or macOS host alike (`install.sh` offers the wizard on macOS hosts too). It walks through every value, writes the files above, and is safe to rerun: a stage whose output already exists is skipped, so a second run only fills gaps. Forgejo is optional; a skipped Forgejo section leaves no `forgejo` section in `config.json`, which disables the forge.

The wizard has nine stages:

1. Config directory and your identity. Creates `~/.config/omp-agent` at mode 700 and records your name and GitHub noreply email in `config.json` (the agent pod adds your `Co-authored-by` trailer from it; sandbox commits carry none).
2. GitHub machine account. Opens the signup page, asks for the account login, then walks through adding it as a collaborator on your repos.
3. GitHub token. A classic PAT with the `repo` scope, checked with `gh api user` using that token, then written to `github/token` at mode 600. The account id from the API gives the commit email.
4. GitHub signing key. An unprotected Ed25519 key in `github/gnupg`, with its public half pasted into the machine account's GPG keys page. `signingKey` records the last 16 characters of its fingerprint.
5. Forgejo instance and agent account. Host, agent user and email. Answer no to leave Forgejo disabled.
6. Forgejo SSH key. An Ed25519 key in `forgejo/`, and `forgejo.host`'s host key scanned into `known_hosts` after you confirm its fingerprint.
7. Forgejo signing key. An unprotected Ed25519 key in `forgejo/gnupg`.
8. Forgejo registration. The wizard asks for the agent's password (hidden, never written), adds the SSH key and the GPG key through the API, creates an `fj` token and writes `forgejo/fj/forgejo-cli/keys.json`.
9. Summary and checks. Shows the file layout and `config.json`, then offers read-only checks: `gh api user` as the agent, `ssh -T` to Forgejo with the agent key, and `fj whoami`.

The old `forgejo/register.sh` is replaced by stages 5 to 8.

## Protect a repo

Run `repo-protect` yourself, in the repo (`install.sh` links it into `~/.local/bin`). It needs your own `gh` token, so the agent cannot run it. It detects the forge from the origin remote, adds the agent user as a collaborator, and applies the rulesets: `default-branch` (squash-only merge, required approvals), `protected-branches` (`main`, `master`, `develop` and `release/**` other than the default branch take only your writes), `protected-tags` (only you may update or delete a tag). Tag creation is left open so release workflows can push tags with `GITHUB_TOKEN` on both user- and organization-owned repositories; existing tags stay fixed, and an old `tag-creation` ruleset is deleted on sight. Any workflow on a pushed branch can still create a tag, so tag creation is not a boundary against an agent with write access. On GitHub, when the Renovate app is installed on the repository, both branch rulesets give it a pull-request-only bypass: Renovate can merge its own pull requests without an approval, but cannot push to a protected branch. Forgejo has no per-user approval exemption, so when Renovate is detected on the repository (a collaborator login containing `renovate`, or a Renovate config file or `package.json` `renovate` key on the default branch) Forgejo branch rules leave required approvals at 0 so Renovate's pull requests can merge; otherwise they require one approval. On Forgejo the approvers are restricted to the user holding the Forgejo token plus any existing approvers, and pushes and tags are restricted to that user plus any existing whitelist entries: the default branch allows no direct pushes, while `main`, `master`, `develop`, `release/**` and all tags allow pushes only by that user or an existing pusher. On a private GitHub repo this sets nothing: GitHub Free has no branch protection or rulesets on private repos. The `agent-push-guard` hook and the rules in `.omp/skills/land/PR.md` (never merge, never approve) and `.omp/skills/land/COMMIT.md` (the protected refs) are then the only guard.

## Protected refs

The agent may push any branch except protected refs: the repo's default branch, `main`, `master`, `develop`, `release/**`, and every tag. It never deletes a protected ref. New branches follow the repo's naming convention, by conventional-commit type: `feat/<topic>`, `fix/<topic>`. When asked to update a PR, the agent pushes to that PR's branch.

Two guards apply the same rule. The forge is the boundary: the rulesets from `repo-protect` refuse the writes at the server. The config hook `agent-push-guard` refuses the same refs on the client before anything is sent, and lets the repo's own hooks run after it; it needs git 2.54 or later, and on older git the forge is the only guard. Never skip or edit a hook.

Commit authorship marks agent commits: they carry the agent's own GPG signature, authored and committed as the agent account. `bin/omp-sandbox` never reads the human name from `config.json`, so sandbox commits carry no `Co-authored-by` trailer. The one exception is the agent pod: `install.sh` bakes a `coauthor-trailer` hook from the pod's `~/.config/omp-agent/` secret when it holds `human.name` and `human.email`, and that hook appends your trailer to the pod's commits.

## Pushing a branch

The agent pushes the current branch with `git push -u origin <branch>`, on both forges. The commits carry the agent's own GPG signature, and each forge verifies it against the key registered on the account, GitHub's under `github/gnupg` or `github/signing-key.asc`, Forgejo's under `forgejo/gnupg` or `forgejo/signing-key.asc`.

Nothing is rewritten or forced. The agent rebases only when asked, and pushes the rebase with `git push --force-with-lease`. If the remote branch holds commits the local branch lacks, git rejects the push, and the agent reports it instead of forcing.

## Working in a fork

In a fork the agent opens its PR against the fork, never against upstream. Both `gh` and `fj` take the repo explicitly, because a fork clone otherwise resolves to the upstream parent.

1. The agent pushes its branch to the fork and opens a PR against the fork's default branch: `gh pr create -R <owner>/<repo> ...` or `fj -H <host> pr -R origin ...`.
2. You read the PR there.
3. You run `git adopt <base>` on your own machine, which re-authors the agent commits as yours.
4. You push the branch to upstream and open the upstream PR yourself.

Step 4 is the reason for step 3: upstream sees your commits, signed and authored by you.

## Working on an open PR branch

When the user asks the agent to update a PR, the agent adds a worktree for that PR's branch, commits there, and pushes normally. No stacked PR is needed.

When the agent was not asked to change the branch itself, and only needs to answer review comments, it stacks a PR:

```sh
git worktree add --no-track -b fix/review-note ~/.omp/wt/<repo>/review-note origin/your-branch
cd ~/.omp/wt/<repo>/review-note
git commit ...
gh pr create -R <owner>/<repo> --head fix/review-note --base your-branch --title ... --body-file ...
```

The base is your branch, so the PR shows only the agent's commits. When it is merged into your branch, the commits land there under the agent's name; run `git adopt <base>` on your branch before the upstream PR if those commits should be yours.

## Adopt agent commits

`git adopt [<base>]` is a git alias in this repo's `.gitconfig`. It runs as you, on your machine, outside the sandbox, and rewrites every commit since `<base>` as yours: author and committer become your git identity, each commit is signed with your key, and nothing is pushed.

```sh
git adopt                 # rewrite the commits since @{upstream}
git adopt origin/main     # or name the base explicitly
```

It calls `git rebase --exec 'git commit --amend --no-edit --reset-author -S' <base>`, so it needs a clean tree.

The commits keep whatever `Co-authored-by` trailers they had, so the line naming you now repeats the author. Replacing it with one naming the agent, `Co-authored-by: <agent-user> <id>+<agent-user>@users.noreply.github.com>`, is optional.

## Merging a PR

The agent opens the PR and stops. In the web UI, either forge, choose **Squash and merge**. The squash commit message keeps the `Co-authored-by` trailers from the branch commits, so the contributions still count. That merge is the sign-off, and it works the same on both forges.
