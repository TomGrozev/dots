# Dotfiles

My personal dotfiles, mainly used to set up dev pods and AI-assisted coding.

## What's Included

### Shell & Core
- **Zsh & Bash**: Full configuration (`.zshrc`, `.zshenv`, `.zprofile`, `.bashrc`) including Oh My Zsh and Powerlevel10k.
- **Environment**: Tool versions via [asdf](https://asdf.io/) (`.tool-versions`).
- **FZF**: Shell integration (`.fzf.bash`, `.fzf.zsh`).

### AI Agent Tooling
- **OMP (Orchestrator)**: High-level agent management, roles, skills, and rules (`.omp/`).
- **Agent Identity Sandbox**: `bin/omp-sandbox` runs omp as the agent identity on Linux hosts (bubblewrap sandbox), macOS hosts (Seatbelt profile via `sandbox-exec`) and in Coder devcontainers (per-launch agent environment, since the pod blocks user namespaces). Coder workspaces get the same `~/.config/omp-agent` directory from Coder user secrets; interactive shells keep the human identity. `bin/ompweb-sandbox`, exported as `OMP_WEB_OMP_BIN` by `.zshenv`, routes ompweb's sessions through the same sandbox. See [Agent forges](docs/agent-forges.md).
- **Codebase Memory**: Knowledge graph MCP for structural codebase analysis.
- **Companion Tools**: Captain Miao (session manager) and r3 (review tool).

### Editor & Git
- **Neovim**: LazyVim-based configuration with custom development plugins (`.config/nvim/`).
- **Git**: GPG signing, delta pager, and global ignores (`.gitconfig`, `.gitignore_global`).
- **PR Workflow**: Agents commit as their own identity on a branch and open a PR; Tom squash-merges it in the web UI (GitHub or Forgejo), and that merge is the sign-off.

### Terminal & System
- **Ghostty**: Modern terminal configuration (`.config/ghostty/`).
- **Zellij**: Multiplexer setup (`.config/zellij/`), including the 0.46 attention inbox for agent panes ([docs](docs/zellij.md)).
- **btop**: Nord-themed system monitor (`.config/btop/`).
- **Yazi**: Terminal file manager (`.config/yazi/`).
- **GitHub CLI**: gh configuration (`.config/gh/`).
- **Updates**: `dots-update` upgrades the host and refreshes the dotfiles (`bin/dots-update`).
- **Safety Net**: CC-safety-net policy management (`.cc-safety-net/`).

## Setup

### Quick Install
```bash
cd ~
git clone https://github.com/TomGrozev/dots dotfiles
cd dotfiles
./install.sh
```

The install script performs the following:
1. **Symlinks**: Maps dotfiles from `~/dotfiles` to home directory, backing up existing files with `.bak`.
2. **Shell**: Installs Oh My Zsh and required plugins (syntax highlighting, autosuggestions) and Powerlevel10k.
3. **Tooling**: Installs binaries for `codebase-memory-mcp`, `captain-miao`, `flate`, and `r3`.
4. **Configuration**: Sets up `.config/` subdirectories for `gh`, `nvim`, `ghostty`, `yazi`, `zellij`, `btop`, and `captain-miao`.
5. **Agents**: Installs essential agent skills (Matt Pocock engineering skills, conventional-commit, frontend-design, avoid-ai-writing) via npm.
6. **Integration**: Configures `r3` public URLs for Coder workspaces.
7. **Arch Linux packages**: On Arch hosts only, installs `packages/arch.txt` with pacman and `packages/aur.txt` with yay (bootstrapped if missing). The list includes `pacman-contrib`, whose `checkupdates` provides the pending-update count (see [Updating](#updating)). On any Linux host, installs omp into `~/.local/bin` when no omp exists, and runs `omp update` when that copy is present; an omp that lives elsewhere on `PATH` (devcontainer image, system install) is left alone. On macOS hosts, `install.sh` likewise links `bin/omp-sandbox` as `~/.local/bin/omp`, leaving the Homebrew-managed omp alone. The omp plugins are reinstalled on each run so they follow their npm range and git branch. Find packages installed outside the lists with `pacman -Qqen` (repo) and `pacman -Qqem` (AUR).
8. **Dictation (Arch Linux desktop)**: On Arch desktops only (not macOS, devcontainers, agent pods or headless hosts), installs OpenWhispr from the AUR and a systemd user service running the vendored `openwhispr-soniox-proxy` in `.config/openwhispr-soniox-proxy/` (MIT; see its `LICENSE`). In OpenWhispr, set **Settings → Speech to Text → Custom** to endpoint `http://127.0.0.1:8788/v1`, model `stt-async-v6`, and your Soniox API key. The unit sets `SONIOX_REGION=jp`; the API key must come from a project in that region (supported values: `us`, `eu`, `jp`, `in`). The proxy asks Soniox for its model list on first use and follows the newest `stt-async-vN`, so a new Soniox release needs no edit; pin `SONIOX_MODEL` to override discovery. It also exposes an OpenAI-compatible `POST /v1/audio/speech` that follows the newest `tts-rt-vN` (pin `SONIOX_TTS_MODEL` to override), but OpenWhispr has no custom TTS provider setting, so that endpoint is unused by OpenWhispr and is only for other OpenAI-compatible clients.
9. **macOS packages**: On macOS hosts only, installs `packages/Brewfile` with `brew bundle --no-upgrade`, run through `bin/dots-brew`. Homebrew stays in the admin-owned system prefix (`/opt/homebrew`), so `dots-brew` runs the command as the owner of the prefix (`admin` on this Mac) via `su` when the current user cannot write it; the admin account owns and updates the packages, and casks needing sudo can still be installed by the admin. Casks stay in the default `/Applications`. The Brewfile mirrors the Arch tool set; macOS-provided and Linux-only packages are omitted.

### Updating
`dots-update` upgrades the machine and then refreshes the dotfiles:

```bash
dots-update          # pull, upgrade packages, run install.sh
dots-update --check  # write the pending count only; no sudo
```

The bare run pulls the repo when the worktree is clean and an upstream exists,
upgrades packages (`yay -Syu` on Arch, `brew update && brew upgrade` on macOS)
and runs `install.sh`, which refreshes omp, the plugins, Zellij plugins, flate,
captain-miao, r3 and the skills. A failed package upgrade stops the run before
`install.sh`.

`dots-update --check` writes the pending count, one integer on one line, to
`${XDG_CACHE_HOME:-$HOME/.cache}/dots/updates`. The zsh prompt reads that file
and shows nothing when it is missing or `0`. Arch counts
repository updates from `checkupdates` and AUR updates from `yay -Qua`;
macOS counts outdated Homebrew formulae and casks. A failed check leaves the
file unchanged.

The count refreshes every six hours from `dots-update-check.timer` on Arch
(enabled by `install.sh`) and from the `dev.dots.update-check` LaunchAgent on
macOS, which also posts a notification when a non-zero count changes.

`packages/Brewfile` is the committed macOS package list; `install.sh` installs
it through `bin/dots-brew` like `packages/arch.txt` on Arch. Package upgrades
run through `bin/dots-brew`, prompting for the admin via `su` when needed.
Update checks read Homebrew's cached metadata when the prefix is admin-owned,
so the LaunchAgent needs no admin prompt.
`packages/Brewfile` holds only top-level formulae and casks. The dump records
explicitly installed packages, not dependency-only formulae, so never add a
dependency by hand. Refresh it from the Mac with:

```bash
bin/dots-brewfile-dump
```

The dump overwrites the file, comments included, so notes stay here in README.

### Agent Pod Mode
An agent pod clones this repo at startup and runs the installer in its lean
profile:

```bash
AGENT_POD=true bash install.sh
```

The pod's image already carries omp, node, git, gh, zsh and the CLI tools
(`miao`, `miao-server`, `zellij`, …), so this mode skips the shell installs
(oh-my-zsh, p10k), the interactive wiring (dotfile and `~/.config` symlinks,
Zellij plugins, `r3`, the captain-miao dashboard) and the devcontainer's
`config-devcontainer.yml` overlay. It links the authored
agent config (`~/.omp/agent/` gets `mcp.json`, `AGENTS.md`, `RULES.md`,
`PERSONALITY.md`, `agents/`, `rules/`, `extensions/`, `skills/{implement,land}` and
`agent-workflow.html`) plus the
cc-safety-net policy, the omp plugins (`cc-safety-net` and the neuralwatt fork)
and the agent skills. Instead of linking `config.yml`, the
mode bakes `.omp/config-agent-pod.yml` into it with `.omp/merge-config.py` (the
same mechanism the devcontainer uses for `config-devcontainer.yml`), and links
`.omp/APPEND_SYSTEM-agent-pod.md` to `~/.omp/agent/APPEND_SYSTEM.md`, which omp
appends to the main session's system prompt. The image itself ships no omp
config, and its `skills.includeSkills` allowlist in that overlay decides which
installed skills the pod's agent can actually read. The same overlay turns off
omp's startup update check and background self-update, because the pod image
owns the binary.

Binary installs that the image does not ship still run in this mode, because each
is guarded by a presence check: `codebase-memory-mcp` lands in `~/.local/bin` on
a fresh pod, and is a no-op wherever it already exists.

### Manual Installation
If you prefer not to use the script, manually symlink the required files:
```bash
ln -s ~/dotfiles/.zshrc ~/.zshrc
ln -s ~/dotfiles/.gitconfig ~/.gitconfig
# ... etc.
```

## Docs
For detailed information on specific components, see the documentation:
- [AI Agent Tooling](docs/ai-agents.md) - Detail on OMP and supporting tools.
- [Polar Desktop](docs/polar.md) - The Hyprland desktop: leader menu, keymap and scripts.
- [Zellij](docs/zellij.md) - The multiplexer setup, agent attention inbox and upgrade notes.

