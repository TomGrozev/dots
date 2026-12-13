# Commit

The branch and the message for every agent commit. `PR.md` covers the push and the PR.

## Branch

Take a branch named `agent/<topic>`, cut from the current base. That prefix is the only branch the agent pushes to: never the default branch, never a person's branch. The pre-push hook in every agent environment refuses any other pushed ref, and `repo-protect` applies the same rule at the forge.

Commit on the branch as the agent's own identity; the sandbox config sets it. Never commit on the default branch.

To change an existing PR branch that someone else owns, branch from it and stack the PR on it:

```sh
git checkout -b agent/<topic> <their-branch>
```

The PR takes `<their-branch>` as its base (`--base` in `PR.md`), which keeps their commits out of the diff. Their branch is never pushed to.

**Done when** the branch holds the checked code.

## Message

The message is text a person reads later: write it to `skill://writing-prose` with that skill's gate run, in the shape `skill://conventional-commit` sets.

Every commit message ends with the trailer:

```
Co-authored-by: Tom Grozev <1491414+TomGrozev@users.noreply.github.com>
```

Accepted conventions are filed by `FILING.md` before the commit. The commit cites the ticket. An `implement-spec` hand-off carries one extra commit: what the final self-review and checks fixed.
