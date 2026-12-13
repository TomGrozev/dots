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

## Merging a PR

The agent opens the PR and stops. In the web UI, either forge, choose **Squash and merge**. The squash commit message keeps the `Co-authored-by: Tom Grozev <...>` trailers from the branch commits, so the contributions still count. That merge is the sign-off, and it works the same on both forges.
