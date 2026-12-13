# Agent forges

One-time setup so agents open PRs on GitHub and Forgejo as their own identity. Both forges read one config directory: `~/.config/omp-agent/` (override with `OMP_AGENT_CONFIG_DIR`, mode 700).

## Config directory

```
~/.config/omp-agent/
├── config.json                     # ids for both forges
├── github-app.pem                  # GitHub App private key, chmod 600
└── forgejo/
    ├── ssh-key, ssh-key.pub        # agent SSH key
    ├── known_hosts
    ├── gnupg/                      # agent signing keyring
    ├── fj/forgejo-cli/keys.json    # fj login token
    └── register.sh                 # one-off registration script
```

`config.json`:

```json
{"human":{"name":"Tom Grozev","email":"1491414+TomGrozev@users.noreply.github.com"},
 "github":{"owner":"TomGrozev","appId":6191264,"slug":"tom-s-agent","botUserId":368434666},
 "forgejo":{"host":"git.theg.house","sshHost":"ssh.git.theg.house","user":"theg-house-agent","email":"agent@theg.house"}}
```

A missing `github` or `forgejo` section disables that forge. No path or name is hardcoded in tools; everything comes from this file.

Tools that read it:

- `bin/gh-agent-token`: mints GitHub App installation tokens.
- `bin/omp-sandbox`: sets the commit identity inside a sandbox.
- `bin/repo-protect`: applies branch protection.
- `bin/forge`: picks `gh` or `fj` from the repo's origin remote.
- `bin/git-adopt`: runs as you, not as an agent, and rewrites agent commits as yours.

Forge detection: a remote URL whose host is `github.com` is GitHub; a host equal to `forgejo.host` or `forgejo.sshHost` is Forgejo; anything else is an error.

## GitHub App setup

1. GitHub, personal account, Settings > Developer settings > GitHub Apps > New GitHub App.
2. GitHub App name: your choice, for example `tom-s-agent`. Homepage URL: your site.
3. Webhook: untick **Active**. No webhook.
4. Permissions:
   - Contents: Read and write
   - Pull requests: Read and write
   - Issues: Read and write
   - Metadata: Read-only
5. Create. Note the App ID and the slug (the name in the URL).
6. Install the App on **All repositories** (left sidebar under the App's settings, or the install prompt).
7. Generate a private key and save it to `~/.config/omp-agent/github-app.pem`, then `chmod 600` it.
8. Put `owner`, `appId`, `slug` and `botUserId` in the `github` section of `config.json`.

Get `botUserId` as yourself, replacing the slug:

```sh
gh api users/tom-s-agent%5Bbot%5D --jq .id
```

The bot commits as `<slug>[bot]` with the email `<botUserId>+<slug>[bot]@users.noreply.github.com`.

Verify: `bin/gh-agent-token` prints an installation token. If it prints a token, the key, App ID and installation are wired up.

## Forgejo agent setup

Create the agent user (`theg-house-agent`) on the Forgejo instance. Then run `~/.config/omp-agent/forgejo/register.sh` once; it registers the agent and puts the credentials in place:

- SSH key pair under `forgejo/`, with the instance's host key in `known_hosts`.
- A GPG signing key in `forgejo/gnupg/`, added to the agent user's Forgejo profile.
- An `fj` login token in `forgejo/fj/forgejo-cli/keys.json`.

## Protect a repo

Run `bin/repo-protect` in the repo. It detects the forge from the origin remote and sets squash-only merge, requires approvals, and (on Forgejo) adds the agent user as a collaborator. On a private GitHub repo this sets nothing: GitHub Free has no branch protection or rulesets on private repos. The rules in `.omp/skills/land/PR.md` (never merge, never push to the default branch) are then the only guard.

## Agent branches

An agent pushes only to a branch named `agent/<topic>`. It never pushes to the default branch, and it never pushes to a person's branch. `repo-protect` and the sandbox bash policy enforce the rule; the rule itself lives in `.omp/skills/land/PR.md`.

The prefix is not decoration. It tells `git adopt`, and you reading `git branch`, which commits came from an agent and which branch is safe to rewrite.

## Pushing an agent branch

Agents publish with `forge push`, never with `git push`, and the difference is not cosmetic. On GitHub the repo's ruleset requires verified signatures, and a bot cannot sign: the GitHub App has no GPG key on the account a commit would verify against, so every commit a raw `git push` delivers shows as unverified and is rejected. GitHub signs commits created through its API itself, so `forge push` replays the branch through the API (`commit-headless`, pinned to a commit in `install.sh`) and the commits arrive verified under the bot's name. The replay rewrites the shas, so the tool resets the local branch onto what it pushed; the shas on the remote are the ones the PR shows.

On Forgejo the agent has a real GPG signing key registered on its profile, so its local commits already verify, and `forge push` is a plain `git push --set-upstream`.

Either way the branch must be named `agent/<topic>`, the tree must be clean, and HEAD must be on the branch. A new remote branch is cut from the fork point with the PR base (default: the remote's default branch, or `--base <branch>`); a remote branch holding commits the local branch lacks is refused rather than force-pushed, so a diverged branch becomes a fresh `agent/<topic>`.

## Working in a fork

In a fork the agent opens its PR against the fork, never against upstream.

1. The agent pushes `agent/<topic>` to the fork and opens a PR with `forge pr create`; that PR targets the fork's default branch.
2. You read the PR there.
3. You run `git adopt` on your own machine, which re-authors the agent commits as yours.
4. You push the branch to upstream and open the upstream PR yourself.

Step 4 is the reason for step 3: upstream sees your commits, signed and authored by you, with the agent credited in a trailer.

## Working on an open PR branch

An agent does not push to a PR branch that is not its own. To answer review comments on your branch, it stacks a PR:

```sh
git checkout -b agent/review-fix your-branch
git commit ...
forge pr create --title ... --body-file ... --base your-branch
```

The base is your branch, so the PR shows only the agent's commits. When it is merged into your branch, the commits land there under the agent's name; run `git adopt` on your branch before the upstream PR if those commits should be yours.

## Adopt agent commits

`git adopt` runs as you, on your machine, outside the sandbox. It rebuilds commits so they are yours: author and committer become your git identity, each selected commit is signed with your key, and the `Co-authored-by` trailer naming you becomes one crediting the agent.

```sh
git checkout agent/topic
git adopt              # pick commits in fzf, then confirm
git adopt --dry-run    # print the plan, change nothing
git adopt --all-agent --yes   # scripting: every agent commit, no prompt
```

The range is `<base>..HEAD`. The base defaults to the merge-base with `upstream/<default branch>` when an `upstream` remote exists, else `origin/<default branch>`; pass one to override it.

The picker lists the commits in the range, oldest first, marks the agent-authored ones (author email is the agent's address from `config.json`) and preselects them. Tab selects, `Ctrl-T` toggles all, and the preview is `git show` for the commit under the cursor. A commit you leave unselected keeps its author.

The commits are rebuilt, not patched. Trees and the index do not change, so no conflict is possible, but every commit after the first rewritten one gets a new hash, including the ones left as authored. The tool refuses a dirty tree, a rebase in progress, and a detached HEAD.

The old history stays at `refs/adopt/backup/<branch>`. Restore it with `git reset --hard refs/adopt/backup/<branch>`. Nothing is pushed: the tool prints the `git push --force-with-lease` to run.

`ADOPT_NO_SIGN=1` skips signing. It exists for tests; a real adopt signs.

## Merging a PR

The agent opens the PR and stops. In the web UI, either forge, choose **Squash and merge**. The squash commit message keeps the `Co-authored-by: Tom Grozev <...>` trailers from the branch commits, so the contributions still count. That merge is the sign-off, and it works the same on both forges.
