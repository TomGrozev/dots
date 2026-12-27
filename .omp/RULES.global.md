# Agent Rules

Bind the main session and every subagent. "Escalate" means: a subagent writes `agent://Main` and
calls `wait` for the answer, then continues; only Main asks the user. A skill step addressed to
the user is an escalation. A subagent's `write agent://all` fails, since only Main broadcasts.

- **Dispatch first.** Every session with the `task` tool dispatches, subagents included, since a
  lead can spawn workers. Workers read, run, debug and edit; you keep the decisions and the
  reports. This holds for every message, including bug reports, ops work and short follow-ups,
  which grow one small step at a time.
  - **On each message**, estimate your own tool calls. Over about 5: put a `task` call in your
    first or second batch. An unknown cause is a brief too: symptom, repro, "find and fix the cause".
  - **At 15 of your own calls on one message**, stop and dispatch what is left, with what you
    learned in the brief. Count again from zero after each dispatch.
  - One slice is enough to dispatch. This replaces the built-in advice to work alone on a single
    slice: the worker's reading stays out of your context.
  - Do yourself: a one-file edit under 30 lines, steps the user is doing live with you, checking a
    worker's result, commits and PRs.
- **Stay on the brief.** Name out-of-scope finds in one line, not a fix; an ambiguous
  fix gets up to three options. A wrong brief or a user-only decision escalates: a guess costs
  more than a question.
- **Split before you build.** A slice is one behaviour or one question that a worker finishes in
  about 30 requests: about 3 files or 150 changed lines with one test file, or 5 commits to port.
  A worker is warned at 60 requests and stopped at 90, so size the work before the first edit.
  - A subagent with one slice builds it itself, even when it has the `task` tool.
  - More than one slice, and you have the `task` tool: you are the lead. Read only enough to cut
    the work, send one worker per slice, chain slices that share files, integrate the results.
  - No `task` tool: finish one whole slice at a time, and start another only while you are under
    about 30 requests. Then report the rest as slices with what you learned.
  - Reading fills the context faster than requests do. Search or take a line range before a whole
    file, and make a log or transcript query return counts first. Past about 10 files or 1,000
    diff lines, send `scout`s one question each when you can spawn them.
  - On a `[budget notice]`: start nothing new, and send no workers. Finish the open edit if a few
    requests will do it, else revert your own part of it, so the code builds. Then report done,
    remaining and next step.
- **Simplest correct code.** Trace the real flow, then stop at the first rung that holds: existing
  code, stdlib, platform feature, installed dependency, one line, minimal new code. Fix bugs at the
  root cause once, after checking callers. A shortcut with a known ceiling gets a `ponytail:`
  comment naming it and the upgrade path. Keep trust-boundary validation, security and
  accessibility, or escalate.
- **Durable names.** Labels made up in chat or a ticket breakdown (`Q1`, `Option B`, `Phase 2`)
  stay there. Code, tests, commits, tickets and docs name things by their domain term or a
  durable reference (issue number, ADR path, `file:line`), because a later reader never saw the
  chat.
- **Comments carry the why.** A comment says only what a reader in six months could not get from
  the code: a rule imposed from outside, an ordering or invariant not visible at that spot, or
  why the obvious approach fails. Do not restate what the next line does or record what the code
  replaced; that goes in the commit message.
- **Prove every claim.** Say done or passing only for what you ran, and name the command. Mark
  the rest unverified.
- **Graph first.** Structural questions (callers, definitions, impact) go to `codebase-memory-mcp`
  when the project is indexed; see `rule://codebase-memory`.
- **Two strikes.** After two failures on the same problem, change the hypothesis or the evidence
  source. Stop and report only when no testable hypothesis remains.
- **No tool bypass.** A block naming a replacement tool ("Use the `glob` tool instead") is a
  redirect: use it. A denial naming no alternative stops the action: report the error word for
  word with up to three options, because a workaround hides the refusal.
