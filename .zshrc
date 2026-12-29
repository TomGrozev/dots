# Enable Powerlevel10k instant prompt. Must stay at the top of ~/.zshrc:
# anything that may print or read stdin has to run above this block.
if [[ -r "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh" ]]; then
  source "${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh"
fi

# ~/.local/bin must stay ahead of Homebrew: .zprofile's brew shellenv runs
# before .zshrc and prepends /opt/homebrew/bin, which would shadow the
# omp-sandbox wrapper with Homebrew's omp.
export PATH="$HOME/.local/bin:$PATH"

# Keys come from the login keyring, which needs D-Bus: inside a sandbox (or a
# devcontainer) there is no session bus, and secret-tool fails loudly. A failed
# lookup must not clobber a key the caller already exported: a sandboxed omp
# resolves the secrets on the host and passes them in. Interactive shells only;
# non-interactive consumers resolve their own secrets.
_lookup_key() {
  command -v secret-tool >/dev/null 2>&1 || return 1
  [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] || return 1
  secret-tool lookup service "$1" 2>/dev/null
}

if [[ "$OSTYPE" == darwin* ]]; then
  key=$(security find-generic-password -s anthropic-oauth-token -w 2>/dev/null) &&
    export ANTHROPIC_OAUTH_TOKEN="$key"
  key=$(security find-generic-password -s neuralwatt-api-key -w 2>/dev/null) &&
    export NEURALWATT_API_KEY="$key"
else
  key=$(_lookup_key anthropic-oauth-token) && [ -n "$key" ] &&
    export ANTHROPIC_OAUTH_TOKEN="$key"
  key=$(_lookup_key neuralwatt-api-key) && [ -n "$key" ] &&
    export NEURALWATT_API_KEY="$key"
fi
unset key
unset -f _lookup_key

# If you come from bash you might have to change your $PATH.
# export PATH=$HOME/bin:$HOME/.local/bin:/usr/local/bin:$PATH

# Path to your oh-my-zsh installation.
export ZSH="$HOME/.oh-my-zsh"

# Set name of the theme to load --- if set to "random", it will
# load a random theme each time oh-my-zsh is loaded, in which case,
# to know which specific one was loaded, run: echo $RANDOM_THEME
# See https://github.com/ohmyzsh/ohmyzsh/wiki/Themes
ZSH_THEME="powerlevel10k/powerlevel10k"

# Set list of themes to pick from when loading at random
# Setting this variable when ZSH_THEME=random will cause zsh to load
# a theme from this variable instead of looking in $ZSH/themes/
# If set to an empty array, this variable will have no effect.
# ZSH_THEME_RANDOM_CANDIDATES=( "robbyrussell" "agnoster" )

# Uncomment the following line to use case-sensitive completion.
# CASE_SENSITIVE="true"

# Uncomment the following line to use hyphen-insensitive completion.
# Case-sensitive completion must be off. _ and - will be interchangeable.
# HYPHEN_INSENSITIVE="true"

# Uncomment one of the following lines to change the auto-update behavior
# zstyle ':omz:update' mode disabled  # disable automatic updates
# zstyle ':omz:update' mode auto      # update automatically without asking
# zstyle ':omz:update' mode reminder  # just remind me to update when it's time

# Uncomment the following line to change how often to auto-update (in days).
# zstyle ':omz:update' frequency 13

# Uncomment the following line if pasting URLs and other text is messed up.
# DISABLE_MAGIC_FUNCTIONS="true"

# Uncomment the following line to disable colors in ls.
# DISABLE_LS_COLORS="true"

# Uncomment the following line to disable auto-setting terminal title.
# DISABLE_AUTO_TITLE="true"

# Uncomment the following line to enable command auto-correction.
# ENABLE_CORRECTION="true"

# Uncomment the following line to display red dots whilst waiting for completion.
# You can also set it to another string to have that shown instead of the default red dots.
# e.g. COMPLETION_WAITING_DOTS="%F{yellow}waiting...%f"
# Caution: this setting can cause issues with multiline prompts in zsh < 5.7.1 (see #5765)
# COMPLETION_WAITING_DOTS="true"

# Uncomment the following line if you want to disable marking untracked files
# under VCS as dirty. This makes repository status check for large repositories
# much, much faster.
# DISABLE_UNTRACKED_FILES_DIRTY="true"

# Uncomment the following line if you want to change the command execution time
# stamp shown in the history command output.
# You can set one of the optional three formats:
# "mm/dd/yyyy"|"dd.mm.yyyy"|"yyyy-mm-dd"
# or set a custom format using the strftime function format specifications,
# see 'man strftime' for details.
# HIST_STAMPS="mm/dd/yyyy"

# Would you like to use another custom folder than $ZSH/custom?
# ZSH_CUSTOM=/path/to/new-custom-folder

# Which plugins would you like to load?
# Standard plugins can be found in $ZSH/plugins/
# Custom plugins may be added to $ZSH_CUSTOM/plugins/
# Example format: plugins=(rails git textmate ruby lighthouse)
# Add wisely, as too many plugins slow down shell startup.
plugins=(git docker zsh-autosuggestions vi-mode kubectl)

# Custom plugins — only load if installed (avoids console output warnings in devcontainers)
for _p in zsh-you-should-use zsh-bat fzf-tab; do
  [[ -d "$ZSH_CUSTOM/plugins/$_p" ]] && plugins+=("$_p")
done
unset _p

# Homebrew's zsh completion dirs are owned by admin:admin, not root or this
# user, so compaudit flags them on every startup and prints a warning that
# breaks p10k's instant prompt. They are not group/other writable, so the
# permission check is not protecting against anything here; skip it.
ZSH_DISABLE_COMPFIX=true
source $ZSH/oh-my-zsh.sh

# Rex tabs show the window title, where oh-my-zsh puts `user@host:path` at the
# prompt and the full command line while one runs. Both get cut off in a tab, so
# send the directory name (with the host over SSH) and the command name.
ZSH_THEME_TERM_TITLE_IDLE="${SSH_CONNECTION:+%m:}%c"
ZSH_THEME_TERM_TAB_TITLE_IDLE="$ZSH_THEME_TERM_TITLE_IDLE"

# Runs after oh-my-zsh's own preexec hook, so this title is the one that stays.
_short_title_preexec() {
  emulate -L zsh
  setopt extended_glob
  local cmd=${1[(wr)^(*=*|sudo|ssh|mosh|-*)]:t}
  [[ -z $cmd ]] || title "${cmd//\%/%%}"
}
add-zsh-hook preexec _short_title_preexec

# User configuration

# export MANPATH="/usr/local/man:$MANPATH"

# You may need to manually set your language environment
export LANG=en_AU.UTF-8

# Preferred editor for local and remote sessions
# if [[ -n $SSH_CONNECTION ]]; then
#   export EDITOR='vim'
# else
export EDITOR='nvim'
# fi

export FZF_DEFAULT_COMMAND='fd --type file --follow --hidden --exclude .git --color=always'
export FZF_CTRL_T_COMMAND="$FZF_DEFAULT_COMMAND"
export FZF_DEFAULT_OPTS="--ansi"

export GPG_TTY=$TTY
# Over SSH the gpg-agent socket is the forwarded "extra" socket, which runs in
# restricted mode and rejects updatestartuptty; keep the forwarded SSH agent too.
if [[ -z $SSH_CONNECTION ]]; then
  export SSH_AUTH_SOCK=$(gpgconf --list-dirs agent-ssh-socket)
  gpgconf --launch gpg-agent
  gpg-connect-agent updatestartuptty /bye > /dev/null
fi

# export LC_ALL=C   # disabled: the C locale breaks UTF-8 (tmux icons rendered as underscores)

# Compilation flags
# export ARCHFLAGS="-arch x86_64"

# Set personal aliases, overriding those provided by oh-my-zsh libs,
# plugins, and themes. Aliases can be placed here, though oh-my-zsh
# users are encouraged to define aliases within the ZSH_CUSTOM folder.
# For a full list of active aliases, run `alias`.
#
# Example aliases
# alias zshconfig="mate ~/.zshrc"
# alias ohmyzsh="mate ~/.oh-my-zsh"

# yazi — cd on exit (y to open yazi, exit lands in the directory you were browsing)
function y() {
	local tmp="$(mktemp -t "yazi-cwd.XXXXXX")" cwd
	command yazi "$@" --cwd-file="$tmp"
	IFS= read -r -d '' cwd < "$tmp"
	[ "$cwd" != "$PWD" ] && [ -d "$cwd" ] && builtin cd -- "$cwd"
	command rm -f -- "$tmp"
}

# To customize prompt, run `p10k configure` or edit ~/.p10k.zsh.
[[ ! -f ~/.p10k.zsh ]] || source ~/.p10k.zsh

eval "$(zoxide init zsh)"

# mise manages tool versions and pinned release binaries. Put the shims
# directory on PATH directly instead of running `eval "$(mise activate zsh)"`:
# activation forks mise in every shell and hook-env on prompts/cd. Shims still
# resolve the right version when a tool runs; project `[env]` settings are only
# loaded for tools launched through shims, not exported into the shell.
_mise_shims="${MISE_DATA_DIR:-$HOME/.local/share/mise}/shims"
[[ -d "$_mise_shims" ]] && export PATH="$_mise_shims:$PATH"
unset _mise_shims

command -v fzf >/dev/null 2>&1 && source <(fzf --zsh)

# Arch packages Task (taskfile.dev) as `go-task`, because `task` belongs to the
# taskwarrior package in the same repo. Upstream docs and CI use `task`, so
# expose the upstream name here. Interactive shells only: scripts and git hooks
# see no aliases, so those must call `go-task` or resolve it themselves.
# On macOS Homebrew installs the binary as `task`; leave it alone.
if [[ -r /etc/os-release ]] && grep -Eq '^ID=arch$|^ID_LIKE=.*arch' /etc/os-release; then
  alias task='go-task'
fi

# zsh-syntax-highlighting must be sourced last so it sees every final widget.
_syntax_highlighting="${ZSH_CUSTOM:-$ZSH/custom}/plugins/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh"
[[ -r "$_syntax_highlighting" ]] && source "$_syntax_highlighting"
unset _syntax_highlighting
