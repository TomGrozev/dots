# commit-as-me

An omp extension with two jobs: strip GitHub credentials from the agent's
process environment, and give the agent one commit path that requires human
approval.

- **Credential stripping.** At load the omp process env loses every
  GitHub-reaching credential, so the bash tool, the eval kernel and subagent
  shells all fail closed on writes and private reads. Public reads still work.
- **`commit_as_me`.** The agent stages files and writes the message; the tool
  shows the human a confirmation dialog. On approval it runs the real `git`
  with the human's own config and GPG key (e.g. a YubiKey PIN and touch), and
  forces `-S`. The human pushes from their own shell.
- **Built-in commit paths are disabled.** `/commit` and the eval `commit`
  helper build commits in-process with gitoxide and never run `git`, so no
  extension seam can gate them. Load sets a git identity gitoxide rejects, which
  makes those paths fail closed. Use `commit_as_me`.

There is no separate agent account and no trailer to add: the extension uses the
human's existing git identity and signing key.

## What stripping covers

At load the process env gets:

- `SSH_AUTH_SOCK` removed, and `GIT_SSH_COMMAND=false` outside `bin/omp-sandbox`.
  Inside it the sandbox has no human SSH keys, and its generated ssh config
  reaches only the Forgejo agent account, so ssh is left alone.
- `GIT_TERMINAL_PROMPT=0`, so no credential prompt can block.
- `GH_TOKEN`, `GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` set to an invalid
  sentinel, which also defeats the macOS keyring.
- `GIT_CONFIG_GLOBAL` pointed at a credential-less deny config, with
  `GIT_CONFIG_NOSYSTEM=1` and command-scope hardening pairs that reset a
  repo-nominated fsmonitor hook, external diff driver, SSH command and
  credential helpers.
- `GNUPGHOME` pointed at an empty home.

This is not a hermetic jail: code that fetches a secret by other means (another
keychain tool, a hardcoded token, a raw HTTPS call) is outside an in-process
boundary. Only launch-level isolation closes that.

Scratch files live in `~/.config/commit-as-me/`. Inside `bin/omp-sandbox`
(`OMP_SANDBOX=1`) they live on the sandbox tmpfs instead, because `$HOME` is
not writable there.
