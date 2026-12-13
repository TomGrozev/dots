# Agent forges

One-time setup so agents open PRs on GitHub and Forgejo as their own identity. Both forges read one config directory: `~/.config/omp-agent/` (override with `OMP_AGENT_CONFIG_DIR`, mode 700). `bin/agent-forge-setup` creates everything described here.

## Config directory

```
~/.config/omp-agent/
├── config.json                     # ids for both forges
├── github/
│   ├── token                       # classic PAT, one line, chmod 600
│   └── gnupg/                      # machine account's signing keyring
└── forgejo/
    ├── ssh-key, ssh-key.pub        # agent SSH key
    ├── known_hosts
    ├── gnupg/                      # agent signing keyring
    └── fj/forgejo-cli/keys.json    # fj login token
```

`config.json` records who owns each identity. Angle brackets are placeholders, and `id` is a JSON number:

```json
{"human":{"name":"<your name>","email":"<your id>+<your user>@users.noreply.github.com"},
 "github":{"owner":"<your user>","user":"<agent-user>","id":<id>,
           "email":"<id>+<agent-user>@users.noreply.github.com","signingKey":"<16 hex characters>"},
 "forgejo":{"host":"<forgejo host>","sshHost":"ssh.<forgejo host>","user":"<agent-user>","email":"<agent email>"}}
```

A missing `github` or `forgejo` section disables that forge. No path or name is hardcoded in tools; everything comes from this file.

Tools that read it:

- `bin/omp-sandbox`: sets the commit identity inside a sandbox.
- `bin/repo-protect`: applies branch protection.

Forge detection: a remote URL whose host is `github.com` is GitHub; a host equal to `forgejo.host` or `forgejo.sshHost` is Forgejo; anything else is an error.

The commit email is `<id>+<user>@users.noreply.github.com`, which links the commits to the account. The sandbox copies the keyring into a private temp dir so gpg can write there, and git signs with `signingKey` through a wrapper that points at it.

## Setup

Run `bin/agent-forge-setup` on the machine that keeps the credentials. It walks through every value, writes the files above, and is safe to rerun: a stage whose output already exists is skipped, so a second run only fills gaps. Forgejo is optional; a skipped Forgejo section leaves no `forgejo` section in `config.json`, which disables the forge.

The wizard has nine stages:

1. Config directory and your identity. Creates `~/.config/omp-agent` at mode 700 and records your name and GitHub noreply email for the `Co-authored-by` trailers.
2. GitHub machine account. Opens the signup page, asks for the account login, then walks through adding it as a collaborator on your repos.
3. GitHub token. A classic PAT with the `repo` scope, checked with `gh api user` using that token, then written to `github/token` at mode 600. The account id from the API gives the commit email.
4. GitHub signing key. An unprotected Ed25519 key in `github/gnupg`, with its public half pasted into the machine account's GPG keys page. `signingKey` holds the last 16 characters of the fingerprint.
5. Forgejo instance and agent account. Host, SSH host, agent user and email. Answer no to leave Forgejo disabled.
6. Forgejo SSH key. An Ed25519 key in `forgejo/`, and the server's host key scanned into `known_hosts` after you confirm its fingerprint.
7. Forgejo signing key. An unprotected Ed25519 key in `forgejo/gnupg`.
8. Forgejo registration. The wizard asks for the agent's password (hidden, never written), adds the SSH key and the GPG key through the API, creates an `fj` token and writes `forgejo/fj/forgejo-cli/keys.json`.
9. Summary and checks. Shows the file layout and `config.json`, then offers read-only checks: `gh api user` as the agent, `ssh -T` to Forgejo with the agent key, and `fj whoami`.

The old `forgejo/register.sh` is replaced by stages 5 to 8.

## Protect a repo

Run `bin/repo-protect` in the repo. It detects the forge from the origin remote and sets squash-only merge, requires approvals, and (on Forgejo) adds the agent user as a collaborator. On a private GitHub repo this sets nothing: GitHub Free has no branch protection or rulesets on private repos. The rules in `.omp/skills/land/PR.md` (never merge, never approve) and `.omp/skills/land/COMMIT.md` (push only to `agent/<topic>`) are then the only guard.

## Agent branches

An agent pushes only to a branch named `agent/<topic>`. It never pushes to the default branch, and it never pushes to a person's branch. The pre-push hook every agent environment installs refuses any other pushed ref, `repo-protect` applies the same rule at the forge, and the rule itself lives in `.omp/skills/land/COMMIT.md`.

The prefix is not decoration. It tells `git adopt`, and you reading `git branch`, which commits came from an agent and which branch is safe to rewrite.

## Pushing an agent branch

Agents publish with `git push -u origin agent/<topic>`, on both forges. The commits carry the agent's own GPG signature, and each forge verifies it against the key registered on the account, GitHub under `github/gnupg`, Forgejo under `forgejo/gnupg`. The branch must be named `agent/<topic>` and be the current branch.

Nothing is rewritten or forced: if the remote branch holds commits the local branch lacks, git rejects the push, so cut a fresh `agent/<topic>` branch.

## Working in a fork

In a fork the agent opens its PR against the fork, never against upstream. Both `gh` and `fj` take the repo explicitly, because a fork clone otherwise resolves to the upstream parent.

1. The agent pushes `agent/<topic>` to the fork and opens a PR against the fork's default branch: `gh pr create -R <owner>/<repo> ...` or `fj -H <host> pr -R origin ...`.
2. You read the PR there.
3. You run `git adopt <base>` on your own machine, which re-authors the agent commits as yours.
4. You push the branch to upstream and open the upstream PR yourself.

Step 4 is the reason for step 3: upstream sees your commits, signed and authored by you.

## Working on an open PR branch

An agent does not push to a PR branch that is not its own. To answer review comments on your branch, it stacks a PR:

```sh
git checkout -b agent/review-fix your-branch
git commit ...
gh pr create -R <owner>/<repo> --head agent/review-fix --base your-branch --title ... --body-file ...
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
