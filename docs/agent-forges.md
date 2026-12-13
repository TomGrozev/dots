# Agent forges

One-time setup so agents open PRs on GitHub and Forgejo as their own identity. Both forges read one config directory: `~/.config/omp-agent/` (override with `OMP_AGENT_CONFIG_DIR`, mode 700).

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
    ├── fj/forgejo-cli/keys.json    # fj login token
    └── register.sh                 # one-off registration script
```

`config.json`:

```json
{"human":{"name":"Tom Grozev","email":"1491414+TomGrozev@users.noreply.github.com"},
 "github":{"owner":"TomGrozev","user":"tomg-agent","id":328556820,
           "email":"328556820+tomg-agent@users.noreply.github.com","signingKey":"C1888DF9DCA28DDE"},
 "forgejo":{"host":"git.theg.house","sshHost":"ssh.git.theg.house","user":"theg-house-agent","email":"agent@theg.house"}}
```

A missing `github` or `forgejo` section disables that forge. No path or name is hardcoded in tools; everything comes from this file.

Tools that read it:

- `bin/omp-sandbox`: sets the commit identity inside a sandbox.
- `bin/repo-protect`: applies branch protection.

Forge detection: a remote URL whose host is `github.com` is GitHub; a host equal to `forgejo.host` or `forgejo.sshHost` is Forgejo; anything else is an error.

## GitHub machine account setup

GitHub uses a normal machine account, the same model as Forgejo: it has its own token and its own GPG key, so a plain `git push` sends commits that GitHub verifies.

1. Create the machine account (`tomg-agent` here) and add it as a collaborator on each repo.
2. Personal account settings > Developer settings > Personal access tokens > Tokens (classic): generate a token with the `repo` scope. Save it as one line in `~/.config/omp-agent/github/token`, then `chmod 600` it.
3. In `~/.config/omp-agent/github/gnupg`, create an unprotected GPG key. Add its public key to the machine account's GitHub profile.
4. Put `owner`, `user`, `id`, `email` and `signingKey` in the `github` section of `config.json`.

The commit email is `<id>+<user>@users.noreply.github.com`, which links the commits to the account. The sandbox copies the keyring into a private temp dir so gpg can write there, and git signs with `signingKey` through a wrapper that points at it.

Verify: inside a sandbox, `gh api user --jq .login` prints the machine account.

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

The commits keep whatever `Co-authored-by` trailers they had, so the line naming you now repeats the author. Replacing it with one naming the agent, `Co-authored-by: tomg-agent <328556820+tomg-agent@users.noreply.github.com>`, is optional.

## Merging a PR

The agent opens the PR and stops. In the web UI, either forge, choose **Squash and merge**. The squash commit message keeps the `Co-authored-by: Tom Grozev <...>` trailers from the branch commits, so the contributions still count. That merge is the sign-off, and it works the same on both forges.
