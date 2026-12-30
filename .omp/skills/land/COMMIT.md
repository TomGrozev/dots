# Commit

The branch and the message for every agent commit. `PR.md` covers the push and the PR.

## Branch

Commit on the branch of the task's worktree (`.omp/AGENTS.md` § Work in a worktree), named by the repo's convention, by conventional-commit type: `feat/<topic>` or `fix/<topic>`. Push any branch except protected refs: the repo's default branch, `main`, `master`, `develop`, `release/**`, and every tag. Never delete a protected ref, and never commit on the default branch. The forge rulesets from `repo-protect` are the boundary; the config hook `agent-push-guard` (git 2.54 and later) refuses the same refs early and lets the repo's own hooks run after it. Never skip or edit a hook.

Commit on the branch as the agent's own identity; the sandbox config sets it.

When asked to update a PR, work in a worktree of that PR's branch and push to it. To comment on a PR you were not asked to change, branch from it and stack the PR on it:

```sh
git worktree add --no-track -b fix/review-note ~/.omp/wt/<repo>/review-note origin/<their-branch>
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
