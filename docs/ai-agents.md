# AI Agent Tooling

This repository integrates several tools for AI-assisted coding, centered around the `omp` orchestrator.

## OMP (Orchestrator)

The orchestrator manages agent sessions, roles, and tool integrations.

- **Configuration**:
  - `.omp/config.yml`: Primary configuration for models, agents, and settings.
  - `.omp/config-agent-pod.yml`: Agent-pod overrides, merged into `config.yml` by `install.sh` under `AGENT_POD=true`.
  - `.omp/config-devcontainer.yml`: Devcontainer overrides, merged the same way under `DEVCONTAINER=true`.
  - `.omp/merge-config.py`: Script to merge the above configurations. `bash.patterns` lives only in `config.yml`; the pod overlay sets `merge.dropBashPrompts`, which keeps the deny rules and drops the `prompt` rules, since nobody answers a prompt there. The devcontainer overlay does not: the owner is present and answers prompts.
- **Knowledge Graph**: `mcp.json` defines the Model Context Protocol server connections (e.g., `codebase-memory-mcp`).
- **Agent Ecosystem**:
  - **Roster**: Defined in the `# Delegation` section of `.omp/AGENTS.md`.
  - **Personality**: `.omp/PERSONALITY.md` (installed as `~/.omp/agent/PERSONALITY.md`) replaces the omp `pragmatic` personality text with: answer first, short, plain words, explain project terms, and a pre-send check for chat replies.
  - **Agent files**: subagent definitions in `.omp/agents/`. Each `model:` is a role alias from `modelRoles` in `.omp/config.yml`.
  - **Skills**: Found in `.omp/skills/` (local) and `~/.agents/skills/` (upstream). `to-tickets`, `implement` and `implement-spec` are local forks of Matt Pocock's skills, edited directly; `install.sh` removes their upstream copies so the local ones shadow them. `land`, `onboard`, `calibrate`, `r3` and `writing-prose` are written here from scratch. `security-review` comes from `getsentry/skills` and installs on the laptop only. An agent pod links only the local `implement`, `land` and `writing-prose` skills, and the image's `skills.includeSkills` allowlist decides which installed skills it can read. Fourteen skills are model-visible; `skills.manualSkills` hides `apple-design`, `frontend-design`, `domain-modeling`, `conventional-commit` and `pr`, which the agent reaches only when asked.
  - **Naming**: the domain-terms file is `GLOSSARY.md` and the coding-standards file is `CODING_STANDARDS.md` (repo root; in a fork, under `.omp/`). Their existence marks the repo as onboarded.
  - **Prose rule**: workflow prose avoids em-dashes (U+2014); `skill://writing-prose` holds the rule for durable text. The omp rule `.omp/rules/prose-tells.md` checks the text the agent writes through its tools (files, commit messages, PR bodies, artifacts), not chat replies, and reminds it to fix what it just wrote; it never interrupts an answer.
  - **Report**: each project agent defines an `output` schema in its file that fits its job (`task.structured: true` in `.omp/config.yml`); a built-in worker (`task`, `scout`, `sonic`) gets an `outputSchema` only when Main needs to read single fields.
  - **Rules**: Global and role-specific guardrails in `.omp/RULES.global.md` (installed as `~/.omp/agent/RULES.md`, kept to eight short named rules) and `.omp/rules/`, including the stack packs (`stack-elixir`, `stack-phoenix`, `stack-typescript`). RULES.md points structural questions at codebase-memory; the details live in the `codebase-memory` rule.
  - **Delegation**: the routing table, roster and pages rule in `.omp/AGENTS.md` replace the former prose sections.
  - **Extensions**: Custom functionality plugins in `.omp/extensions/`.
- **Settings**: `mnemopi.recallLimit: 3` (fewer memories injected on the first turn) and `mnemopi.autoRetain: false`: Mnemopi saves only chosen facts, by the rule in `AGENTS.md` § Memory. The advisor runs only when the main model is not `anthropic/claude-opus*`; its role `advisor` is `neuralwatt/glm-5.3-flash:low`, it reviews at the end of a turn (`advisor.reviewMode: agent-end`), and only a blocker note restarts the agent (`advisor.continueSeverity: blocker`).
- **Pages**: to explain structure, a flow or a design, the agent builds a `diagram-design` HTML page under `~/.cache/omp-pages/` (never `/tmp`) and shows it inline with an `<iframe>` whose `src` is relative to cwd; a tall page is split across frames or exported as a PNG. An r3 html artifact is only for a page the user will review or comment on; code review rounds stay diff artifacts. See `AGENTS.md` § Pages.
- **Monitoring**: `WATCHDOG.md` describes the automated oversight process.
- **Workflow**: See the [agent workflow](agent-workflow.html) for the collaboration map.

## Companion Tools

- **r3**: Review tool for human-agent handoffs, installed by mise (`npm:@hyperlogue/r3` in `.config/mise/config.toml`) on every mode but the agent pod.
- **Rex**: terminal server in the Coder workspaces, reached from Rex for Mac over `coder config-ssh`. Where `rex` is on PATH, `install.sh` runs `rex skill setup --agent pi` so omp gets Rex's skill (omp is a pi fork); Rex finds the agent's pane through `$REX_BLOCK`.
- **Codebase Memory MCP**: Provides a knowledge graph of the repository, installed by mise.
- **PR workflow**: Agents commit as their own identity on a branch and open a PR; the human approves and squash-merges it in the web UI. See [Agent forges](agent-forges.md).
- **Sandbox**: `bin/omp-sandbox` installs as `~/.local/bin/omp` on Linux hosts, macOS hosts and in Coder devcontainers, running omp as the agent identity there. On Linux hosts it uses bubblewrap; on macOS, which has no user namespaces, it applies a Seatbelt profile via `sandbox-exec` (deprecated by Apple, so the wrapper probes it and fails closed rather than running omp unsandboxed); in devcontainers it runs omp under a Landlock filesystem domain via `setpriv`, with the per-launch agent environment (temp GNUPGHOME, generated git config, agent gh token and fj shim) from the same `~/.config/omp-agent` directory, which Coder populates from user secrets. Missing config falls back to `omp-agent` with signing off. Interactive shells keep the human identity, and `coder ssh -A -G <workspace>` forwards human SSH and GPG for signing there; omp does not see that forwarded agent. Run `/add-dir <path>` and then `/sandbox-restart` to make another directory writable. The wrapper asks for approval in the terminal and resumes the session. Running subagents, background jobs and an active `/collab` room end with the old process. See [Agent forges](agent-forges.md).
- **Diagrams**: use `skill://diagram-design` output (SVG) wherever the artifact renders SVG; mermaid only where it cannot. Rich pages follow the pages rule above.
