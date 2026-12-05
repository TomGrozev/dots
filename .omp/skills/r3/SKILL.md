---
name: r3
description: "Anything on r3: publish a diff or page for human review, run a review round, or handle feedback the user left on r3."
---

# r3

Start with the bootstrap: run `r3 guide` once per session (fallback: `npx --yes @hyperlogue/r3@latest guide`) for replies, restore and watch. Before preparing an artifact kind for the first time, run `r3 guide html`, `r3 guide files` or `r3 guide diff` for that kind. The publishing worker runs its own guide. This skill adds only what this workflow and omp need.

A round is one human review on r3.

Publishing is a worker's job: dispatch `sonic` for a diff or a new version of one, and `task`
only when an r3 `html` artifact carries content the user reviews. Give it the artifact id, the
base, the order file and your summary text. It publishes the artifact, runs `r3 publish` and
returns the URL; its result auto-delivers, so end the turn after dispatch and do not poll it
(`wait` in a loop, `read proc://<id>`). You write the summary and thread text, never the
artifact content. That text is durable: write it to `skill://writing-prose` and run its gate on
it before you hand it to the worker.

## The artifact

Each ticket gets one `diff` artifact (ad-hoc work: one per task). The first round of the ticket
creates it, whichever gate that is; each later round publishes the current diff to it as a new
version. The user archives the artifact at the end of each round, so a later round, or a chat
answer copied to a thread after the archive, starts with `r3 restore <id>`. The id goes in the
hand-over to `land`.

The worker publishes the patch in reading order: entry point first, then down the call path,
with tests beside the code they cover. List the paths in an order file and pass it to git:

```sh
git add -N <new files>   # untracked files reach `git diff` only as intent-to-add
git diff -O<order file> <base> | r3 publish <id> --stdin-diff --summary '<summary>'
```

The summary renders markdown, but not mermaid.

r3 writes need `R3_AGENT_SESSION`; the `r3-agent-session` extension sets it. Never pass `--human`.

## A page

An `html` artifact on r3 is only for a page whose content the user will review or comment on.
A page that only explains a change (its structure, flow or design) follows the **Pages** rule:
the worker builds it under `~/.cache/omp-pages/` and it is shown inline in chat, never
published. Decisions and answers stay in threads on the diff.

## Waiting

omp gets no r3 notifications. Start a watch for each artifact of the round, give the user the
links, and end the turn:

```
bash {command: "r3 watch <id> --timeout 0", async: true, timeout: 0}
```

Its output wakes the session when the user acts; never poll. The job's exit starts your next
turn on its own, so the turn ends there; `wait` just holds this one open. Handle the exit as the
guide says, then watch again. Exit 0 means the user archived the diff: the round ends, and you
archive the page.

A watch dies when the session restarts. When the user says there is feedback, or when you
resume a round with no watch running, run `r3 comment fetch <id>` first.

The user may answer in chat. Treat that answer as a thread reply, and copy it to its thread.
