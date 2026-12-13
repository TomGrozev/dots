# PR

PR means a pull request on GitHub or Forgejo. The agent pushes the branch with `git push -u origin agent/<topic>` and opens the PR with the forge's own CLI. Always name the repo: in a fork clone `gh` and `fj` otherwise resolve to the upstream parent.

GitHub:

```sh
gh pr create -R <owner>/<repo> --head agent/<topic> --title ... --body-file ...
```

Use `-R <owner>/<repo>` on every call (`gh pr view`, `diff`, `comment --body-file`, `checks`, `list`), and add `--base <branch>` when stacked and `--draft` for a draft.

Forgejo:

```sh
fj -H <forgejo host> pr -R origin create --head agent/<topic> --body-file ... <title>
```

`-R origin` names the remote whose repo the PR targets, and `-H <host>` keeps fj off github.com. The title is positional; `--base <branch>` stacks, and a draft is a `WIP: ` title prefix. Read with `fj -H <host> pr -R origin view [<n>]` (append `diff` for the patch), `status [<n>]`, and `search` for the list.

The agent never merges, never pushes to the default branch, and never approves a review. The PR waits for the user, who reviews it and squash-merges it in the web UI. That merge is his sign-off. Note: on a private GitHub repo there is no server-side branch protection (GitHub Free), so the rules here are the only guard.

## Optional r3 pre-review

Before opening the PR, offer one r3 round (hitl work, or afk work with a note that spans several files): dispatch a `sonic` worker for the diff. It publishes the diff artifact, runs `r3 publish` and returns the URL. Its result auto-delivers, so end the turn instead of polling. You write the card, notes and threads, never the diff content; the text is public, so gate it with `skill://writing-prose`. A thread opens with its choice: the choice or question, one line; what the code does now, one sentence; what the other option would cost, one line. Revise until the user archives the artifact. **Done when** the round is archived or declined.

## Branch and commit

Take a branch named `agent/<topic>`, cut from the current base. That prefix is the only branch the agent pushes to: never the default branch, never a person's branch. `repo-protect` and the bash policy enforce it. Commit on the branch as the agent's own identity; the sandbox config sets it. Never commit on the default branch.

To change an existing PR branch that someone else owns, branch from it and stack a PR on it:

```sh
git checkout -b agent/<topic> <their-branch>
gh pr create -R <owner>/<repo> --head agent/<topic> --base <their-branch> --title ... --body-file ...
```

Use the Forgejo command above when the repo lives there. The base keeps their commits out of the diff. Their branch is never pushed to.

Write each commit message as `COMMIT.md` § Message says. Every commit message ends with the trailer:

```
Co-authored-by: Tom Grozev <1491414+TomGrozev@users.noreply.github.com>
```

An `implement-spec` hand-off carries one extra commit: what the final self-review and checks fixed.

On an attended PR, accepted conventions are filed by `FILING.md` before the commit.

**Done when** the branch holds the checked code.

## Publish

Opening the PR pushes the branch, which is publishing: it is covered by the ask rule in `.omp/AGENTS.md` § Ask before you act.

Push it with `git push -u origin agent/<topic>`, never to the default branch or a person's branch, and one branch per push. Commits are signed with the agent's own GPG key on both forges, so they arrive verified; nothing is rewritten. If the remote branch holds commits the local branch lacks, the push is rejected: cut a new `agent/<topic>` branch, never force.

Open the PR with the command above and write the body in `skill://pr`'s shape; for an existing PR, put the same text in a comment (`gh pr comment -R <owner>/<repo> --body-file ...` or `fj -H <host> pr -R origin comment --body-file ...`). Start with the card, then the reading order as a list of paths, then:

- **Defaults**: each choice made without asking the user, one line each, 5 at most, with the alternative as a question. Collect them from the workers' `defaults`, plus `summary`, `issues` and `surface_additions` where one explains a default, and your own choices.

A claim with no other proof on the PR (a command and its output, or a link) goes in the card; there is no separate claims block.

A See it run result (screenshot, recording, or real command output) goes in the body too: the PR is where that result gets judged.

When the **Pages** rule calls for a page, build it and show it inline in chat; the PR body stays text.

Line-level review comments have no common command. On GitHub use `gh api`; on Forgejo use the Forgejo API with the token in fj's `keys.json`. When that is not worth it, put the note in a PR comment citing the file and line.

**Done when** the PR carries the card, notes and defaults, and its URL is in hand.

## Close the tickets

`Closes #N` per tracker ticket in the body closes it on merge. A local ticket goes to `**Status:**` `in-review (#<n>)`: it is not done and not on the frontier. The next `implement` or `implement-spec` run sets it to `done`, naming the PR.

## Hand-offs

- **Open PR made by someone else**: publish the card and notes to it as above, ask nothing.
- **Unattended run**: keep a proposed convention as a PR note.
- **After publication**: the PR waits for the user's review and squash-merge before it lands. That review is the hitl review, so `land` ends at publication.
- The user's tidy is their own commits on the branch, covered by CI.
- The repo needs a required CI check on the default branch before merge; `onboard` offers to turn it on.

Report: the card, then `PR: <url>`.
