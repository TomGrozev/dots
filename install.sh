#!/bin/bash

# Dotfiles install script
# Symlinks dotfiles from this repo to ~ and installs plugins and tools.
#
# Modes come from bin/dots-mode:
#   linux-host    the owner's Arch desktop; omp runs in bubblewrap
#   macos         the owner's Mac; omp runs under Seatbelt (bin/omp-sandbox)
#   devcontainer  Coder workspace; packages are image-owned and omp runs with
#                 the agent identity from Coder secrets / env
#   agent-pod     unattended Kelos pod (`omp -p`); disposable, full install
#
# A default run converges: links, install-if-missing, cmp-gated system files and
# stamp-gated skills/plugins. It must stay fast and work offline. `--refresh`
# adds the network update steps (oh-my-zsh/p10k/plugin pulls, skills update, omp
# plugin updates, hyprpm update, mise install from the committed lock) and is
# what dots-update calls after its own git pull and package upgrade.
#
# In the agent pod the Kelos entrypoint passes `--config
# $HOME/.omp/agent/config.yml`, so the baked config.yml is the single user-level
# config that ranks above the cloned repo's project config. The image ships no
# overlay of its own: .omp/config-agent-pod.yml and APPEND_SYSTEM-agent-pod.md
# arrive from this clone, along with the git identity, signing key, token and
# co-author trailer baked from the read-only ~/.config/omp-agent/ secret.

set -e

DOTFILES_DIR="$(cd "$(dirname "$0")" && pwd)"
ZSH_CUSTOM="${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}"
LOCAL_BIN="$HOME/.local/bin"
# The real omp binary lives outside ~/.local/bin: on a Linux host or
# devcontainer that path is the sandbox wrapper symlink, so every install step
# addresses the binary directly.
OMP_REAL="$HOME/.local/lib/omp/omp"
OMP_AGENT_DIR="$HOME/.omp/agent"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/dots"

# Architecture detection (only for choosing release assets).
UNAME_ARCH="$(uname -m)"

DOTS_MODE="$("$DOTFILES_DIR/bin/dots-mode")"
DOTS_DESKTOP=false
if "$DOTFILES_DIR/bin/dots-mode" --desktop; then
  DOTS_DESKTOP=true
fi
# Steps that talk to the running compositor or user session need a live
# session; config and link steps use DOTS_DESKTOP alone so dots-update works
# over SSH.
HAS_SESSION=false
if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  HAS_SESSION=true
fi
REFRESH=false
case "${1:-}" in
--refresh) REFRESH=true ;;
"") ;;
*)
  echo "usage: $0 [--refresh]" >&2
  exit 2
  ;;
esac
# A pod is disposable, so every start is a full first-run install.
if [ "$DOTS_MODE" = "agent-pod" ]; then
  REFRESH=true
fi

mkdir -p "$OMP_AGENT_DIR" "$LOCAL_BIN" "$CACHE_DIR"
# The pod's image owns ~/.config; the lean profile links only .config/mise into it.
if [ "$DOTS_MODE" != "agent-pod" ]; then
  mkdir -p "$HOME/.config"
fi

# --- Helpers ---

sha256_text() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$1" | sha256sum | awk '{print $1}'
  else
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
  fi
}
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Queue user-unit actions instead of calling systemctl inside each section: the
# unit files are linked first, then flush_user_actions runs one daemon-reload
# and every enable/start/restart at the end of the run.
USER_SYSTEMD_QUEUE=()
queue_user_action() {
  USER_SYSTEMD_QUEUE+=("$1:$2")
}
flush_user_actions() {
  [ "${#USER_SYSTEMD_QUEUE[@]}" -eq 0 ] && return 0
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "  WARNING: systemctl not found; skipped: ${USER_SYSTEMD_QUEUE[*]}"
    USER_SYSTEMD_QUEUE=()
    return 0
  fi
  if ! systemctl --user daemon-reload; then
    echo "  WARNING: systemctl --user is unavailable; run these after logging in:"
    for item in "${USER_SYSTEMD_QUEUE[@]}"; do
      printf '    systemctl --user %s %s\n' "${item%%:*}" "${item#*:}"
    done
    USER_SYSTEMD_QUEUE=()
    return 0
  fi
  local item action unit
  for item in "${USER_SYSTEMD_QUEUE[@]}"; do
    action="${item%%:*}"
    unit="${item#*:}"
    case "$action" in
    enable) systemctl --user enable "$unit" || echo "  WARNING: could not enable $unit" ;;
    enable-now) systemctl --user enable --now "$unit" || echo "  WARNING: could not enable $unit" ;;
    start) systemctl --user start "$unit" || echo "  WARNING: could not start $unit" ;;
    restart) systemctl --user restart "$unit" || echo "  WARNING: could not restart $unit" ;;
    esac
  done
  USER_SYSTEMD_QUEUE=()
}

# Symlink source → target, backing up any pre-existing real file/dir to *.bak.
# Skips (with a warning) when the source is absent, so stale entries surface
# instead of producing dangling symlinks.
link_entry() {
  local source="$1" target="$2" label="$3"
  if [ ! -e "$source" ]; then
    echo "  Skipping $label (source not found: $source)"
    return 0
  fi
  mkdir -p "$(dirname "$target")"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "  Backing up existing $label → ${label}.bak"
    mv "$target" "${target}.bak"
  fi
  ln -sfn "$source" "$target"
  echo "  Linked $label"
}

# Print the first real omp on PATH, skipping this repo's sandbox wrapper
# (bin/omp-sandbox, which ~/.local/bin/omp symlinks to on Linux hosts and
# devcontainers). Empty and nonzero when only the wrapper is present.
find_omp_binary() {
  local old_ifs=$IFS dir candidate target
  IFS=:
  for dir in $PATH; do
    [ -n "$dir" ] || dir=.
    candidate="$dir/omp"
    [ -x "$candidate" ] && [ ! -d "$candidate" ] || continue
    target=$(readlink -f "$candidate" 2>/dev/null) || target=""
    if [ "$target" = "$DOTFILES_DIR/bin/omp-sandbox" ]; then
      continue
    fi
    IFS=$old_ifs
    printf '%s\n' "$candidate"
    return 0
  done
  IFS=$old_ifs
  return 1
}

# Print one string field of a JSON file by dotted path, e.g. github.user (empty
# when absent). node is the one interpreter the pod image is guaranteed to
# carry; python3 and jq are not. The arguments travel as env vars because the
# pod's node is bun, whose `-e` drops the first positional argument.
pod_json_value() {
  POD_JSON_FILE=$1 POD_JSON_KEY=$2 node -e '
    const c = JSON.parse(require("fs").readFileSync(process.env.POD_JSON_FILE, "utf8"));
    const v = process.env.POD_JSON_KEY.split(".").reduce((o, k) => (o == null ? o : o[k]), c);
    process.stdout.write(typeof v === "string" ? v : "");
  ' 2>/dev/null || true
}

# Pods sign with the agent account's own key, not the human's, so bake plain
# git config from the read-only files a secret mounts at ~/.config/omp-agent/,
# the same layout as a host: config.json (github.*, forgejo.*, human.*), a
# credential and an armored passphrase-less secret key per forge (github/token,
# github/signing-key.asc, forgejo/ssh-key, forgejo/known_hosts,
# forgejo/fj/forgejo-cli/keys.json, forgejo/signing-key.asc; a host keeps two
# gnupg dirs instead). Nothing secret is copied into a config file: the GitHub
# credential helper reads the token at call time, and each key is imported into
# the pod's own keyring.
#
# Both forges' repositories get the account that owns them, so the Forgejo
# identity lives in an include file that only matches Forgejo remotes.
bake_agent_pod_git() {
  local creds_dir="$HOME/.config/omp-agent"
  local config_file="$creds_dir/config.json"
  local token_file="$creds_dir/github/token"
  local wiring_dir="$HOME/.config/agent-git"
  local gnupg_home="${GNUPGHOME:-$HOME/.gnupg}"
  local name email github_fpr forgejo_fpr fj_host fj_user fj_email
  local human_name human_email fj_data ssh_config

  if ! command -v node >/dev/null 2>&1; then
    echo "  WARNING: node not found; cannot read $config_file"
    return 0
  fi
  if [ ! -r "$config_file" ]; then
    echo "  WARNING: $config_file is missing or unreadable; skipping the git identity"
    return 0
  fi

  name=$(pod_json_value "$config_file" github.user)
  email=$(pod_json_value "$config_file" github.email)
  if [ -n "$name" ] && [ -n "$email" ]; then
    git config --global user.name "$name"
    git config --global user.email "$email"
    echo "  Git identity: $name <$email>"
  else
    echo "  WARNING: $config_file has no github.user/github.email; user.name and user.email stay unset"
  fi

  mkdir -p "$gnupg_home"
  chmod 700 "$gnupg_home"

  # Import one forge's armored key and print the fingerprint it holds. Both
  # keys land in this one keyring, so each forge's git section has to name its
  # own key: listing secret keys would hand it whichever key sorts first.
  pod_import_key() {
    local file=$1 fpr
    [ -r "$file" ] || return 1
    fpr=$(gpg --homedir "$gnupg_home" --batch --with-colons \
      --import-options show-only --import "$file" 2>/dev/null |
      awk -F: '$1 == "fpr" { print $10; exit }')
    [ -n "$fpr" ] || return 1
    gpg --homedir "$gnupg_home" --batch --quiet --import "$file" 2>/dev/null || return 1
    printf '%s\n' "$fpr"
  }

  github_fpr=$(pod_import_key "$creds_dir/github/signing-key.asc") || {
    github_fpr=""
    echo "  WARNING: no secret key in $creds_dir/github/signing-key.asc; commits stay unsigned"
  }

  mkdir -p "$wiring_dir"

  if [ -s "$token_file" ]; then
    if command -v gh >/dev/null 2>&1; then
      # gh stores the token in ~/.config/gh/hosts.yml, where the agent's own gh
      # calls (omp's bash tool) find it without an env var. gh refuses to log in
      # while GH_TOKEN or GITHUB_TOKEN is set (Kelos injects GITHUB_TOKEN from
      # the Workspace secret), so log in without them; at run time an injected
      # token still wins over hosts.yml.
      if head -n1 "$token_file" | env -u GH_TOKEN -u GITHUB_TOKEN gh auth login --hostname github.com --with-token >/dev/null 2>&1; then
        echo "  gh: authenticated for GitHub"
      else
        echo "  WARNING: gh auth login failed; gh commands stay unauthenticated"
      fi
      if [ -n "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ]; then
        echo "  NOTE: GH_TOKEN/GITHUB_TOKEN is set; gh uses it ahead of $token_file"
      fi
    else
      echo "  WARNING: gh not found; skipping gh authentication"
    fi
  fi

  # Forgejo's agent account, plus the global hooks. bin/agent-git-wiring writes
  # all of it, the same files a sandbox gets: the Forgejo identity in an include
  # file matched per remote URL, the ssh config, the pre-push guard and the
  # co-author trailer.
  fj_host=$(pod_json_value "$config_file" forgejo.host)
  fj_user=$(pod_json_value "$config_file" forgejo.user)
  fj_email=$(pod_json_value "$config_file" forgejo.email)
  human_name=$(pod_json_value "$config_file" human.name)
  human_email=$(pod_json_value "$config_file" human.email)

  wiring_args=(
    --creds "$creds_dir"
    --out "$wiring_dir"
    --github-name "$name"
    --github-email "$email"
  )
  [ -n "$github_fpr" ] && wiring_args+=(--github-key "$github_fpr")
  if [ -n "$human_name" ] && [ -n "$human_email" ]; then
    wiring_args+=(--human-name "$human_name" --human-email "$human_email")
  else
    echo "  No human.name/human.email in $config_file; commits carry no co-author trailer"
  fi
  if [ -n "$fj_host" ] && [ -n "$fj_user" ]; then
    wiring_args+=(--forgejo-host "$fj_host" --forgejo-user "$fj_user")
    [ -n "$fj_email" ] && wiring_args+=(--forgejo-email "$fj_email")
    forgejo_fpr=$(pod_import_key "$creds_dir/forgejo/signing-key.asc") || forgejo_fpr=""
    if [ -n "$forgejo_fpr" ]; then
      wiring_args+=(--forgejo-key "$forgejo_fpr")
    else
      echo "  WARNING: no secret key in $creds_dir/forgejo/signing-key.asc; Forgejo commits stay unsigned"
    fi
    # ssh skips a private key that the pod's user owns when others can read it,
    # and the Secret mount's owner and mode depend on the pod's securityContext,
    # so keep a private copy at a path ssh always accepts.
    if [ -r "$creds_dir/forgejo/ssh-key" ]; then
      mkdir -p "$HOME/.ssh"
      chmod 700 "$HOME/.ssh"
      install -m 600 "$creds_dir/forgejo/ssh-key" "$wiring_dir/forgejo-ssh-key"
      wiring_args+=(--forgejo-ssh-key "$wiring_dir/forgejo-ssh-key")
    fi
  fi

  "$DOTFILES_DIR/bin/agent-git-wiring" "${wiring_args[@]}"
  # The global config is the entry point git reads; it pulls in the generated
  # file, which carries the identity, the credential helper and the config hooks.
  git config --global --replace-all include.path "$wiring_dir/gitconfig"
  if [ -n "$github_fpr" ]; then
    echo "  Commit signing (GitHub): $github_fpr"
  fi
  if [ -n "$fj_host" ] && [ -n "$fj_user" ] && [ -n "$forgejo_fpr" ]; then
    echo "  Commit signing (Forgejo): $forgejo_fpr"
  fi

  # fj reads its keys file only from XDG_DATA_HOME/forgejo-cli, so link the
  # mounted one there rather than copying a token into a writable path.
  if [ -r "$creds_dir/forgejo/fj/forgejo-cli/keys.json" ]; then
    fj_data="${XDG_DATA_HOME:-$HOME/.local/share}"
    mkdir -p "$fj_data/forgejo-cli"
    ln -sfn "$creds_dir/forgejo/fj/forgejo-cli/keys.json" "$fj_data/forgejo-cli/keys.json"
    echo "  fj: logged in as $fj_user on $fj_host"
  fi

  # ssh applies the first value it sees, so the include goes first.
  if [ -f "$wiring_dir/ssh-config" ]; then
    ssh_config="$HOME/.ssh/config"
    if ! grep -qsF "Include $wiring_dir/ssh-config" "$ssh_config"; then
      {
        printf 'Include %s\n\n' "$wiring_dir/ssh-config"
        cat "$ssh_config" 2>/dev/null || true
      } >"$ssh_config.new"
      mv "$ssh_config.new" "$ssh_config"
      chmod 600 "$ssh_config"
    fi
    echo "  Forgejo ssh: $fj_host with the agent key"
  fi
}

# --- sudo, asked once ---

# Ask for the sudo password here and keep that credential cached for the rest of
# the run, so pacman, makepkg, yay and the /etc installs do not each ask again.
# sudo keeps the cache itself; this script never reads or stores a password.
#   `sudo -v` validates the password and caches the credential.
#   sudo drops an idle cache after 15 minutes (timestamp_timeout) and an AUR
#   build runs longer. `sudo -n -v` refreshes that same cache without a prompt
#   and fails once the cache is gone, so the background loop can neither block
#   nor hang the install.
SUDO_KEEPALIVE_PID=""
prime_sudo() {
  if [ "$(id -u)" -eq 0 ]; then
    return 0
  fi
  if ! sudo -v; then
    echo "  WARNING: sudo is not primed; a later step asks for the password again"
    return 0
  fi
  (while sudo -n -v 2>/dev/null; do sleep 60; done) &
  SUDO_KEEPALIVE_PID=$!
  trap 'kill "$SUDO_KEEPALIVE_PID" 2>/dev/null' EXIT
}

# --- Arch Linux system packages ---
# Runs on linux-host only: devcontainer packages belong to the image (even when
# its base is Arch), and macOS/pods get their tools elsewhere. hyprland and
# hyprtoolkit are listed even though hyprpm and hyprpolkitagent pull them in:
# --needed never upgrades a package that only ever arrived as a dependency, so
# the next hyprgraphics or aquamarine soname bump would break the transaction on
# an out-of-date system.
if [ "$DOTS_MODE" = "linux-host" ] && [ -f /etc/arch-release ]; then
  echo ""
  echo "Installing Arch packages..."
  # One password prompt here covers every root step in this script.
  prime_sudo

  # Superlogical's package signing key, pinned by fingerprint. The same key is
  # already trusted on the owner's host (/etc/pacman.d/gnupg, uid "Superlogical
  # Package Signing <hello@superlogical.com>"), so a downloaded key that does
  # not carry this fingerprint is refused before it is signed.
  REX_KEY_FPR="E28636AC71905C6DDE40C1EDFAA6B80F641307A7"
  if [ ! -f /etc/pacman.d/rex.conf ]; then
    echo "  Adding the Rex pacman repository..."
    rex_key="$(mktemp)"
    rex_gnupg="$(mktemp -d)"
    curl -fsSL https://pkgs.superlogical.com/rex/keys/rex.asc -o "$rex_key"
    if ! gpg --homedir "$rex_gnupg" --with-colons --show-keys "$rex_key" 2>/dev/null |
      awk -F: '$1 == "fpr" { print $10 }' | grep -qxF "$REX_KEY_FPR"; then
      echo "  ERROR: the Rex key from https://pkgs.superlogical.com/rex/keys/rex.asc does not contain the pinned fingerprint $REX_KEY_FPR" >&2
      rm -rf "$rex_key" "$rex_gnupg"
      exit 1
    fi
    sudo pacman-key --init
    sudo pacman-key --add "$rex_key"
    sudo pacman-key --lsign-key "$REX_KEY_FPR"
    rm -rf "$rex_key" "$rex_gnupg"
    sudo tee /etc/pacman.d/rex.conf >/dev/null <<'EOF'
[rex]
SigLevel = Required DatabaseRequired
Server = https://pkgs.superlogical.com/rex/arch/stable/$arch
EOF
    grep -qxF 'Include = /etc/pacman.d/rex.conf' /etc/pacman.conf ||
      echo 'Include = /etc/pacman.d/rex.conf' | sudo tee -a /etc/pacman.conf >/dev/null
  fi
  # The -S below needs the [rex] package list. Fetching it is a full -Syu, as Arch
  # requires: -Sy followed by -S would be a partial upgrade.
  if [ ! -f /var/lib/pacman/sync/rex.db ]; then
    sudo pacman -Syu --noconfirm
  fi

  # Only ask pacman/yay for names missing from the local database: --needed
  # still resolves every target and yay would query the AUR on every run.
  arch_missing="$(pacman -T $(<"$DOTFILES_DIR/packages/arch.txt") 2>/dev/null || true)"
  if [ -n "$arch_missing" ]; then
    # shellcheck disable=SC2086
    sudo pacman -S --needed --noconfirm $arch_missing
  else
    echo "  Arch packages already installed"
  fi

  aur_missing="$(pacman -T $(<"$DOTFILES_DIR/packages/aur.txt") 2>/dev/null || true)"
  if [ -n "$aur_missing" ]; then
    # AUR packages go through yay; bootstrap it from the prebuilt yay-bin when
    # absent.
    if ! command -v yay &>/dev/null; then
      echo "  Bootstrapping yay..."
      yay_build="$(mktemp -d)"
      git clone --quiet --depth=1 https://aur.archlinux.org/yay-bin.git "$yay_build"
      (cd "$yay_build" && makepkg -si --noconfirm)
      rm -rf "$yay_build"
    fi
    # shellcheck disable=SC2086
    yay -S --needed --noconfirm $aur_missing
  else
    echo "  AUR packages already installed"
  fi

  # The personal Rex server: a per-user rex.socket plus lingering, so it starts
  # at boot and Rex clients find it. Safe to rerun. /usr/bin/rex is named because
  # the units point at whichever binary runs this, and an older manual install in
  # ~/.local/bin would win on PATH. Needs a user systemd, which a chroot lacks.
  if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -x /usr/bin/rex ]; then
    /usr/bin/rex server install
  fi
fi

# --- GTK / icon theming (desktop only) ---
# gsettings needs a running session; papirus-folders edits the icon theme and is
# stamped so a re-run without changes skips it.
if [ "$DOTS_MODE" = "linux-host" ] && [ "$DOTS_DESKTOP" = true ] &&
  [ "$HAS_SESSION" = true ] && command -v gsettings >/dev/null 2>&1; then
  echo ""
  echo "Applying Nord GTK theme..."

  gsettings set org.gnome.desktop.interface gtk-theme Nordic
  gsettings set org.gnome.desktop.interface icon-theme Papirus-Dark
  gsettings set org.gnome.desktop.interface cursor-theme Nordzy-cursors
  gsettings set org.gnome.desktop.interface color-scheme prefer-dark
  gsettings set org.gnome.desktop.interface font-name 'FiraCode Nerd Font 11'

  # Papirus-Dark is the icon theme the bar and launcher use; nordic folders
  # keep its directory icons in the same palette.
  if command -v papirus-folders >/dev/null 2>&1; then
    papirus_stamp="$CACHE_DIR/papirus-folders"
    if [ "$(sed -n 1p "$papirus_stamp" 2>/dev/null || true)" != "nordic" ]; then
      papirus-folders -C nordic --theme Papirus-Dark &&
        printf 'nordic\n' >"$papirus_stamp"
    fi
  fi
fi

# --- OpenWhispr + Soniox proxy (desktop only) ---
# Soniox ships no Linux desktop app (its installers are macOS/Windows only), so
# the dictation UI here is OpenWhispr. OpenWhispr's Custom provider speaks the
# OpenAI /v1/audio/transcriptions shape, while Soniox's API is job-based async
# (upload → create → poll → fetch); openwhispr-soniox-proxy translates between
# the two on localhost. Skipped on macOS (official Soniox app), in devcontainers
# and agent pods (no audio stack), and on headless Linux hosts.
if [ "$DOTS_MODE" = "linux-host" ] && [ "$DOTS_DESKTOP" = true ] &&
  [ -f /etc/arch-release ]; then
  echo ""
  echo "Installing OpenWhispr + Soniox proxy..."

  # AUR-only package: yay was bootstrapped by the Arch block above.
  if [ -n "$(pacman -T openwhispr-bin 2>/dev/null || true)" ]; then
    yay -S --needed --noconfirm openwhispr-bin
  fi

  # Proxy source lives in this repo. Link it before starting the unit so its
  # %h/.config WorkingDirectory resolves; the generic .config link loop runs
  # later, after this service has already restarted.
  link_entry "$DOTFILES_DIR/.config/openwhispr-soniox-proxy" \
    "$HOME/.config/openwhispr-soniox-proxy" ".config/openwhispr-soniox-proxy"

  # User unit: starts with the session and restarts on failure. The Soniox key
  # stays out of the unit — the proxy forwards each request's Bearer token.
  link_entry "$DOTFILES_DIR/.config/systemd/user/openwhispr-soniox-proxy.service" \
    "$HOME/.config/systemd/user/openwhispr-soniox-proxy.service" \
    ".config/systemd/user/openwhispr-soniox-proxy.service"
  if command -v systemctl >/dev/null 2>&1; then
    if ! systemctl --user is-enabled --quiet openwhispr-soniox-proxy.service 2>/dev/null; then
      queue_user_action enable openwhispr-soniox-proxy.service
    fi
    # Restart only when the proxy source moved or the unit is not running, and
    # only inside a live session: dots-update over SSH leaves the restart to the
    # next desktop run.
    proxy_stamp="$CACHE_DIR/openwhispr-proxy-rev"
    proxy_rev="$(git -C "$DOTFILES_DIR" log -1 --format=%H -- .config/openwhispr-soniox-proxy 2>/dev/null || true)"
    if [ -z "$proxy_rev" ]; then
      proxy_rev="$(sha256_text "$(cat "$DOTFILES_DIR/.config/openwhispr-soniox-proxy/src/server.ts" 2>/dev/null)")"
    fi
    if [ "$HAS_SESSION" = true ] &&
      { [ "$(sed -n 1p "$proxy_stamp" 2>/dev/null || true)" != "$proxy_rev" ] ||
        ! systemctl --user is-active --quiet openwhispr-soniox-proxy.service 2>/dev/null; }; then
      queue_user_action restart openwhispr-soniox-proxy.service
      printf '%s\n' "$proxy_rev" >"$proxy_stamp"
      echo "  Proxy listening on http://127.0.0.1:8788"
    fi
  else
    echo "  WARNING: systemctl not found; start the proxy manually with:"
    echo "    (cd \"$HOME/.config/openwhispr-soniox-proxy\" && bun run src/server.ts)"
  fi
fi

# --- Install Oh My Zsh ---
# Skipped in the agent pod, whose image ships its own shell. Clones happen on
# first install; pulling updates is refresh work (parallel, output printed after
# every job finishes so the log stays readable).
if [ "$DOTS_MODE" != "agent-pod" ]; then
  echo ""
  echo "Installing Oh My Zsh..."

  if [ -d "$HOME/.oh-my-zsh" ]; then
    echo "  Oh My Zsh already installed, skipping"
  else
    echo "  Installing Oh My Zsh..."
    git clone --quiet --depth=1 https://github.com/ohmyzsh/ohmyzsh.git "$HOME/.oh-my-zsh"
  fi

  echo ""
  echo "Installing Oh My Zsh plugins..."

  plugins=(
    "zsh-users/zsh-syntax-highlighting"
    "zsh-users/zsh-autosuggestions"
    "MichaelAquilina/zsh-you-should-use"
    "fdellwing/zsh-bat"
    "Aloxaf/fzf-tab"
  )

  p10k_dir="$ZSH_CUSTOM/themes/powerlevel10k"
  pull_pids=()
  pull_files=()
  pull_labels=()

  if [ "$REFRESH" = true ] && [ -d "$HOME/.oh-my-zsh" ]; then
    pull_out="$(mktemp)"
    (cd "$HOME/.oh-my-zsh" && git pull --quiet) >"$pull_out" 2>&1 &
    pull_pids+=("$!")
    pull_files+=("$pull_out")
    pull_labels+=("oh-my-zsh")
  fi

  for plugin in "${plugins[@]}"; do
    plugin_name=$(basename "$plugin")
    plugin_dir="$ZSH_CUSTOM/plugins/$plugin_name"
    if [ -d "$plugin_dir" ]; then
      echo "  $plugin_name already installed"
    else
      echo "  Installing $plugin_name..."
      git clone --quiet "https://github.com/$plugin" "$plugin_dir"
    fi
    if [ "$REFRESH" = true ] && [ -d "$plugin_dir" ]; then
      pull_out="$(mktemp)"
      (cd "$plugin_dir" && git pull --quiet) >"$pull_out" 2>&1 &
      pull_pids+=("$!")
      pull_files+=("$pull_out")
      pull_labels+=("$plugin_name")
    fi
  done

  echo ""
  echo "Installing Powerlevel10k theme..."
  if [ -d "$p10k_dir" ]; then
    echo "  Powerlevel10k already installed"
  else
    echo "  Installing Powerlevel10k..."
    git clone --quiet --depth=1 "https://github.com/romkatv/powerlevel10k.git" "$p10k_dir"
  fi
  if [ "$REFRESH" = true ] && [ -d "$p10k_dir" ]; then
    pull_out="$(mktemp)"
    (cd "$p10k_dir" && git pull --quiet) >"$pull_out" 2>&1 &
    pull_pids+=("$!")
    pull_files+=("$pull_out")
    pull_labels+=("powerlevel10k")
  fi

  for i in "${!pull_pids[@]}"; do
    if ! wait "${pull_pids[$i]}"; then
      echo "  WARNING: ${pull_labels[$i]} pull failed"
    fi
    if [ -s "${pull_files[$i]}" ]; then
      echo "  ${pull_labels[$i]} pull output:"
      sed 's/^/    /' "${pull_files[$i]}"
    fi
    rm -f "${pull_files[$i]}"
  done
fi # agent-pod guard: shell installs (oh-my-zsh, its plugins, p10k)

# --- Remove targets dropped from the dotfiles ---
# A commit that removes a dotfile or an install step leaves the previously
# installed copy behind: symlinks dangle (their source is gone) and non-symlink
# artifacts (git clones, plugin links) linger. Clean these before re-linking so
# removals propagate to existing installs, not only to fresh ones.
echo ""
echo "Removing stale targets..."

# (a) Symlinks in the managed roots that point into the repo but whose source no
# longer exists. Any entry dropped from the arrays below self-cleans here.
for root in "$HOME" "$HOME/.config" "$OMP_AGENT_DIR" "$LOCAL_BIN"; do
  find "$root" -maxdepth 1 -type l 2>/dev/null | while read -r link; do
    case "$(readlink "$link")" in
    "$DOTFILES_DIR"/*)
      if [ ! -e "$link" ]; then
        echo "  Removing stale link $link (source gone)"
        rm -f "$link"
      fi
      ;;
    esac
  done
done

# (b) Paths created by install steps that have since been removed from this
# script. When you delete an install block, add the paths it created here.
obsolete_paths=(
  "$HOME/.pi/agent/stt.json"                                  # pi-voice-stt Soniox STT config (removed 6f153196)
  "$HOME/.local/share/pi-voice-stt"                           # pi-voice-stt git clone
  "$HOME/.omp/plugins/node_modules/pi-voice-stt"              # pi-voice-stt omp plugin link
  "$HOME/.omp/plugins/node_modules/@mikefreno/omp-neuralwatt" # published neuralwatt port, superseded by the fork spec (see OMP_PLUGINS)
  "$HOME/.omp/plugins/node_modules/@aliou/pi-neuralwatt"      # old pi-neuralwatt fork, superseded by omp-neuralwatt (see OMP_PLUGINS)
  "$HOME/.config/zellij"                                      # Zellij multiplexer removed from the dotfiles
  "$HOME/.config/captain-miao"                                # captain-miao session manager removed
  "$HOME/.local/bin/miao"                                     # captain-miao binaries
  "$HOME/.local/bin/miao-server"
  "$HOME/.local/state/captain-miao"
  "$HOME/.local/bin/plannotator"                              # replaced by r3
)
# omp plugins whose install block has been replaced: deregister each so omp
# prunes its own state (node_modules link + omp-plugins.lock.json); the
# filesystem removals below are the fallback. `uninstall` exits 1 when the
# plugin is already gone, hence the swallowed status.
obsolete_plugins=(
  pi-voice-stt                # removed 6f153196
  "@mikefreno/omp-neuralwatt" # superseded by the TomGrozev fork spec (see OMP_PLUGINS)
  "@aliou/pi-neuralwatt"      # old fork, superseded by TomGrozev/omp-neuralwatt (see OMP_PLUGINS)
)
omp_uninstall=""
if [ -x "$OMP_REAL" ]; then
  omp_uninstall="$OMP_REAL"
else
  omp_candidate="$(command -v omp 2>/dev/null || true)"
  if [ -n "$omp_candidate" ] && [ "$(readlink -f "$omp_candidate" 2>/dev/null)" != "$DOTFILES_DIR/bin/omp-sandbox" ]; then
    omp_uninstall="$omp_candidate"
  fi
fi
if [ -n "$omp_uninstall" ]; then
  for plugin in "${obsolete_plugins[@]}"; do
    if [ -e "$HOME/.omp/plugins/node_modules/$plugin" ]; then
      "$omp_uninstall" plugin uninstall "$plugin" &>/dev/null || true
    fi
  done
fi
for path in "${obsolete_paths[@]}"; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    echo "  Removing obsolete $path"
    rm -rf "$path"
  fi
done
# Prune directories the removals above emptied.
rmdir "$HOME/.pi/agent" "$HOME/.pi" 2>/dev/null || true
rmdir "$HOME/.omp/plugins/node_modules/@mikefreno" "$HOME/.omp/plugins/node_modules/@aliou" 2>/dev/null || true

# --- Bake the agent pod git identity ---
# Runs before the (skipped) dotfile wiring below and only for a pod: the pod's
# identity, signing key, token and co-author trailer come from the mounted
# secret, never from this repo's .gitconfig.
if [ "$DOTS_MODE" = "agent-pod" ]; then
  echo ""
  echo "Baking the agent pod git identity..."
  bake_agent_pod_git
fi

# --- Symlink dotfiles ---
# Skipped in agent-pod mode: the pod's image owns the shell/dotfile wiring, and
# the pod must not take this repo's git identity. `.gitconfig` carries the
# human's user.name/user.email and `commit.gpgsign = true` against a signing key
# that exists only on the laptop; the pod bakes its own git config instead (see
# the block above).
if [ "$DOTS_MODE" != "agent-pod" ]; then
  echo ""
  echo "Creating symlinks..."

  files=(
    .gitconfig
    .gitignore_global
    .zshrc
    .zshenv
    .zprofile
    .p10k.zsh
    .bashrc
  )

  for file in "${files[@]}"; do
    link_entry "$DOTFILES_DIR/$file" "$HOME/$file" "$file"
  done

  # --- Symlink .config subdirectories ---
  echo ""
  echo "Creating .config symlinks..."

  config_dirs=(btop ghostty nvim rex yazi mise git)

  # The Polar Hyprland desktop configs belong to the owner's Linux host; the
  # desktop flag is independent of $DISPLAY so dots-update over SSH links them.
  if [ "$DOTS_DESKTOP" = true ]; then
    config_dirs+=(hypr noctalia fuzzel polar)
  fi

  for dir in "${config_dirs[@]}"; do
    link_entry "$DOTFILES_DIR/.config/$dir" "$HOME/.config/$dir" ".config/$dir"
  done

  # Host commands: headless linux hosts and macOS get them; the devcontainer's
  # packages belong to the image and it has no session to schedule the check.
  if [ "$DOTS_MODE" = "linux-host" ] || [ "$DOTS_MODE" = "macos" ]; then
    link_entry "$DOTFILES_DIR/bin/dots-mode" "$LOCAL_BIN/dots-mode" "~/.local/bin/dots-mode"
    link_entry "$DOTFILES_DIR/bin/dots-update" "$LOCAL_BIN/dots-update" "~/.local/bin/dots-update"
    # repo-protect sets a repo's merge rules; the human runs it with his own
    # forge credentials, so it belongs on the host like dots-update.
    link_entry "$DOTFILES_DIR/bin/repo-protect" "$LOCAL_BIN/repo-protect" "~/.local/bin/repo-protect"
  fi

  # Polar desktop scripts. The glob picks up new scripts without touching this
  # list; Hyprland's config puts ~/.local/bin on PATH so binds call them bare.
  if [ "$DOTS_DESKTOP" = true ]; then
    for script in "$DOTFILES_DIR"/bin/polar-*; do
      [ -e "$script" ] || continue
      link_entry "$script" "$LOCAL_BIN/$(basename "$script")" "~/.local/bin/$(basename "$script")"
    done

    # Noctalia generates its Qt palette from the Nord theme in config.toml.
    # qt6ct is what actually applies it to Qt apps, so point qt6ct at the
    # generated colours unless the user already picked a scheme.
    if command -v noctalia >/dev/null 2>&1; then
      qt6ct_conf="$HOME/.config/qt6ct/qt6ct.conf"
      if [ ! -f "$qt6ct_conf" ]; then
        mkdir -p "$HOME/.config/qt6ct"
        cat >"$qt6ct_conf" <<QT6CT
[Appearance]
color_scheme_path=$HOME/.config/qt6ct/colors/noctalia.conf
custom_palette=true
QT6CT
      fi

      # Catalog plugins are fetched from Noctalia's built-in official and
      # community sources; config.toml lists the same set as enabled. The IPC
      # call needs the running compositor, and already-listed plugins are left
      # alone so a re-run does not issue 18 IPC commands.
      if [ "$HAS_SESSION" = true ]; then
        echo ""
        echo "Enabling Noctalia plugins..."
        noctalia_enabled="$(noctalia msg plugins list 2>/dev/null || true)"
        for plugin in \
          noctalia/bitwarden noctalia/notes noctalia/world_clock \
          noctalia/screen_recorder noctalia/wallpaper_depth \
          k4n4t4/hypr-submap 83raiders/scroll-indicator gcap0n1/f1 \
          jrohland/claudecode omertahaoztop/neuralwatt \
          yuuto/arch-updater mahmoudomiesh/network-monitor 3ri4ng0ld/ip-monitor \
          yahya637/process-monitor alexander/screen-toolkit \
          soulmanyes/workspace-restore nirusaki/clearclock \
          darulqutni-q/github-contributions-desktop; do
          if printf '%s\n' "$noctalia_enabled" | grep -Fq "$plugin"; then
            continue
          fi
          noctalia msg plugins enable "$plugin" >/dev/null 2>&1 ||
            echo "  WARNING: could not enable ${plugin}; run inside the session: noctalia msg plugins enable ${plugin}"
        done
      fi
    else
      echo "  Skipping Noctalia setup (package not installed yet)"
    fi

    # Ghostty scope drop-in; sighup.conf explains why.
    link_entry "$DOTFILES_DIR/.config/systemd/user/app-ghostty-surface-transient-.scope.d" \
      "$HOME/.config/systemd/user/app-ghostty-surface-transient-.scope.d" \
      ".config/systemd/user/app-ghostty-surface-transient-.scope.d"

    # Hyprland plugins. A plugin is C++ linked against the exact running
    # compositor, so this step builds rather than installs: hyprpm reads the
    # version from the live session, and `update` refreshes the headers and
    # rebuilds every added repository. The plugins themselves load at login from
    # plugins.lua, so a re-run here is what keeps them valid after a Hyprland
    # upgrade. Failures must not abort the install: a plugin that does not build
    # for this Hyprland version leaves the desktop working without it.
    if [ "$HAS_SESSION" = true ] && command -v hyprpm >/dev/null 2>&1; then
      echo ""
      echo "Installing Hyprland plugins..."
      # hyprpm writes /var/cache/hyprpm through sudo and runs a bare `sudo -k`
      # when each privileged command ends (dropSudo in
      # hyprpm/src/helpers/Sys.cpp), which would throw away the credential
      # primed at the start and ask for the password again. `sudo -n -v` does
      # not prompt: prime_sudo already asked, so a failure here means sudo
      # cannot prompt at all and the plugin build is skipped as before.
      if ! sudo -n -v 2>/dev/null; then
        echo "  WARNING: plugins skipped, hyprpm needs sudo to write /var/cache/hyprpm"
        echo "  Run in a terminal: hyprpm update && hyprpm add <url> && hyprpm enable <name>"
      else
        (
          set -e
          # hyprpm finds the superuser binary through PATH (findInPath in
          # hyprpm/src/helpers/Sys.cpp), so a `sudo` earlier on PATH is the one
          # it runs. This wrapper ignores exactly that bare `-k` and forwards
          # every other call to the real sudo, so the single prompt covers the
          # whole plugin build. Nothing is stored: the wrapper only skips a
          # cache drop, and the cache expires on its own.
          SUDO_WRAPPER="$(mktemp -d)"
          trap 'rm -rf "$SUDO_WRAPPER"' EXIT
          cat >"$SUDO_WRAPPER/sudo" <<'WRAPPER'
#!/bin/sh
# hyprpm drops sudo's cached credential after each privileged command.
# install.sh asks for the password once, so that drop is ignored here.
[ "$1" = "-k" ] && [ "$#" -eq 1 ] && exit 0
exec /usr/bin/sudo "$@"
WRAPPER
          chmod 755 "$SUDO_WRAPPER/sudo"
          export PATH="$SUDO_WRAPPER:$PATH"

          # `add` refuses to build against stale headers, so `update` runs
          # first after a Hyprland change. The stamp is the running Hyprland
          # version line; `--refresh` always updates.
          hyprland_stamp_file="$CACHE_DIR/hyprpm-version"
          hyprland_version_line="$(hyprctl version 2>/dev/null | head -n1 || true)"
          if [ "$REFRESH" = true ] || [ "$(sed -n 1p "$hyprland_stamp_file" 2>/dev/null || true)" != "$hyprland_version_line" ]; then
            hyprpm update ||
              echo "  WARNING: a plugin failed to rebuild for this Hyprland version"
            printf '%s\n' "$hyprland_version_line" >"$hyprland_stamp_file"
          fi
          # repo url | hyprpm plugin name | hyprpm repository name
          # hyprpm names a repository once and lists every plugin inside it, so
          # the third field is what `remove` needs for a retry. A repository
          # with one plugin repeats its name. The URL keeps its own colons, so
          # the fields are separated by a pipe.
          plugin_repos=(
            "https://github.com/sandwichfarm/hyprexpo|hyprexpo|hyprexpo"
            "https://github.com/VirtCode/hypr-dynamic-cursors|dynamic-cursors|dynamic-cursors"
            "https://github.com/micha4w/Hypr-DarkWindow|Hypr-DarkWindow|Hypr-DarkWindow"
            "https://github.com/hyprwm/hyprland-plugins|hyprfocus|hyprland-plugins"
            "https://github.com/hyprnux/hyprglass|hyprglass|HyprGlass"
          )
          # hyprpm has no query for one plugin's state, so the helpers read its
          # `hyprpm list` entry. The line after the plugin name reads
          # `enabled: true`, `enabled: false`, or, when the last build failed,
          # `enabled: Plugin failed to build`.
          plugin_listed() { hyprpm list 2>/dev/null | grep -q "Plugin ${1}$"; }
          plugin_entry() { hyprpm list 2>/dev/null | grep -A1 "Plugin ${1}$"; }
          plugin_failed() { plugin_entry "$1" | grep -q "Plugin failed to build"; }
          plugin_enabled() { plugin_entry "$1" | grep -q "enabled: .*true"; }

          # Named so the warning says which Hyprland the plugin rejected.
          hyprland_version="$(hyprctl version 2>/dev/null | head -n1 | awk '{print $2}')"
          hyprland_version="${hyprland_version:-this Hyprland version}"

          for entry in "${plugin_repos[@]}"; do
            repo="${entry%%|*}"
            rest="${entry#*|}"
            plugin="${rest%%|*}"
            repo_name="${rest#*|}"
            # An entry without the third field keeps the old single-plugin
            # behaviour, where the repository and plugin share a name.
            if [[ $repo_name == "$rest" ]]; then
              repo_name="$plugin"
            fi
            # `add` stores the repository hash even when the build fails, and
            # `update` skips a repository whose hash still matches. A plugin
            # that failed once would therefore never be rebuilt, even after
            # upstream supports this Hyprland. Removing it makes the `add`
            # below a real retry. `remove` takes the repository name, not the
            # plugin name: hyprland-plugins holds several plugins.
            if plugin_failed "$plugin"; then
              echo "  Retrying ${plugin}: its last build failed"
              hyprpm remove "$repo_name" <<<y >/dev/null 2>&1 || true
            fi
            if ! plugin_listed "$plugin"; then
              # `add` asks "Are you sure? [Y/n]" before it clones a repository.
              # The list above is the trust decision, so the answer comes from
              # here. The output stays on the terminal: when it was captured, the
              # question was hidden and the install waited with a blank screen.
              #
              # `add` exits 0 even when the build fails, so the outcome is read
              # from `hyprpm list` below, not from its exit code.
              hyprpm add "$repo" <<<y || true
            fi
            # A failed build is the normal outcome after a Hyprland upgrade:
            # hyprpm builds a plugin only for the Hyprland versions its
            # hyprpm.toml pins. `enable` refuses such a plugin without saying
            # why, so it is not asked; the warning names the real cause instead.
            if plugin_failed "$plugin"; then
              echo "  WARNING: ${plugin} does not build for Hyprland ${hyprland_version}"
              echo "  The plugin stays off. Re-run install.sh once it supports this version."
              continue
            fi
            # `enable` also loads the plugin; an already-enabled plugin is left
            # alone so a re-run does not touch the load state.
            if ! plugin_enabled "$plugin"; then
              hyprpm enable "$plugin" || echo "  WARNING: could not enable ${plugin}"
            fi
          done
        )
      fi
    else
      echo ""
      echo "  Skipping Hyprland plugins (hyprpm not installed)"
    fi

    # hyprpolkitagent's unit is shipped disabled, so without this no password
    # prompt ever appears (mounting a drive, any privileged GUI tool). It is a
    # session service bound to graphical-session.target, not a Hyprland child, so
    # it is enabled here rather than listed in autostart.lua. `start` (not
    # restart) so re-running install.sh cannot drop an open prompt.
    if command -v systemctl >/dev/null 2>&1; then
      queue_user_action enable hyprpolkitagent.service
      # The unit is ConditionEnvironment=WAYLAND_DISPLAY, so a first run from a
      # non-Wayland shell cannot start it. Only a live session has a display;
      # a failure later must not abort the install under `set -e`.
      if [ "$HAS_SESSION" = true ] &&
        ! systemctl --user is-active --quiet hyprpolkitagent.service 2>/dev/null; then
        queue_user_action start hyprpolkitagent.service
      fi
      echo "  Enabled hyprpolkitagent"
    else
      echo "  WARNING: systemctl not found; enable the polkit agent manually with:"
      echo "    systemctl --user enable --now hyprpolkitagent.service"
    fi

    # Nord on the Linux console, so ly and plain TTYs match the desktop. System
    # files, hence sudo; the unit's own comment explains why it is not a kernel
    # parameter. ly also gets its own copy in ly-startup.sh, because its VT can
    # come up before the boot-time unit has a text console to paint.
    if command -v systemctl >/dev/null 2>&1 && command -v setvtrgb >/dev/null 2>&1; then
      palette_need=false
      cmp -s "$DOTFILES_DIR/system/etc/vtrgb" /etc/vtrgb || palette_need=true
      cmp -s "$DOTFILES_DIR/system/etc/systemd/system/polar-console-palette.service" \
        /etc/systemd/system/polar-console-palette.service || palette_need=true
      ly_src="$DOTFILES_DIR/system/usr/local/share/polar/ly-startup.sh"
      ly_dst="/usr/local/share/polar/ly-startup.sh"
      if [ -d /etc/ly ] && ! cmp -s "$ly_src" "$ly_dst"; then
        palette_need=true
      fi
      if [ -f /etc/ly/config.ini ] &&
        ! grep -qsxF 'start_cmd = /usr/local/share/polar/ly-startup.sh' /etc/ly/config.ini; then
        palette_need=true
      fi
      if ! systemctl is-enabled --quiet polar-console-palette.service 2>/dev/null ||
        ! systemctl is-active --quiet polar-console-palette.service 2>/dev/null; then
        palette_need=true
      fi
      if [ "$palette_need" = true ]; then
        sudo install -Dm644 "$DOTFILES_DIR/system/etc/vtrgb" /etc/vtrgb
        sudo install -Dm644 "$DOTFILES_DIR/system/etc/systemd/system/polar-console-palette.service" \
          /etc/systemd/system/polar-console-palette.service
        if [ -d /etc/ly ]; then
          sudo install -Dm755 "$ly_src" "$ly_dst"
          if [ -f /etc/ly/config.ini ] &&
            ! grep -qsxF 'start_cmd = /usr/local/share/polar/ly-startup.sh' /etc/ly/config.ini; then
            sudo sed -i 's|^start_cmd = .*|start_cmd = /usr/local/share/polar/ly-startup.sh|' /etc/ly/config.ini
          fi
        fi
        sudo systemctl daemon-reload
        # reenable, not enable: the unit moved from sysinit.target to
        # multi-user.target, and enable alone would leave the old .wants link.
        sudo systemctl reenable polar-console-palette.service
        sudo systemctl start polar-console-palette.service
        echo "  Applied the Nord console palette"
      fi
    fi

    # --- Nord Plymouth boot splash ---
    # The splash is baked into the signed UKI: the theme, the plymouth hook and
    # the cmdline drop-ins are read at mkinitcpio time, and a fresh UKI carries
    # no sbctl signature. Rebuild and re-sign run together, and a failed
    # verification aborts the install before the next boot instead of leaving a
    # UKI that Secure Boot refuses. The install is skipped when every file
    # matches, the theme is selected and every built UKI verifies as signed.
    if ! command -v plymouth-set-default-theme >/dev/null 2>&1; then
      echo "  Skipping the Polar boot splash (plymouth not installed)"
    elif ! command -v sbctl >/dev/null 2>&1; then
      echo "  Skipping the Polar boot splash (sbctl not installed, the UKI could not be re-signed)"
    else
      splash_src="$DOTFILES_DIR/system/usr/share/plymouth/themes/polar"
      splash_need=false
      for file in polar.plymouth polar.script dot.png wordmark.png rule.png; do
        cmp -s "$splash_src/$file" "/usr/share/plymouth/themes/polar/$file" || splash_need=true
      done
      cmp -s "$DOTFILES_DIR/system/etc/mkinitcpio.conf.d/plymouth.conf" \
        /etc/mkinitcpio.conf.d/plymouth.conf || splash_need=true
      cmp -s "$DOTFILES_DIR/system/etc/cmdline.d/10-polar-splash.conf" \
        /etc/cmdline.d/10-polar-splash.conf || splash_need=true
      [ "$(plymouth-set-default-theme 2>/dev/null || true)" = "polar" ] || splash_need=true
      uki_files=()
      for uki in /boot/EFI/Linux/arch-linux.efi /boot/EFI/Linux/arch-linux-fallback.efi; do
        [ -f "$uki" ] || continue
        uki_files+=("$uki")
      done
      if [ "${#uki_files[@]}" -eq 0 ] ||
        ! sudo sbctl verify "${uki_files[@]}" --json 2>/dev/null |
          jq -e 'all(.[]; .is_signed == 1)' >/dev/null; then
        splash_need=true
      fi
      if [ "$splash_need" = false ]; then
        echo "  Polar boot splash already current"
      else
        echo ""
        echo "Installing the Polar boot splash..."
        sudo install -d /usr/share/plymouth/themes/polar
        sudo install -m644 \
          "$splash_src/polar.plymouth" \
          "$splash_src/polar.script" \
          "$splash_src/dot.png" \
          "$splash_src/wordmark.png" \
          "$splash_src/rule.png" \
          /usr/share/plymouth/themes/polar/
        sudo install -Dm644 "$DOTFILES_DIR/system/etc/mkinitcpio.conf.d/plymouth.conf" \
          /etc/mkinitcpio.conf.d/plymouth.conf
        sudo install -Dm644 "$DOTFILES_DIR/system/etc/cmdline.d/10-polar-splash.conf" \
          /etc/cmdline.d/10-polar-splash.conf
        sudo plymouth-set-default-theme polar

        # Keep the pre-splash UKIs once, so a theme that breaks early boot can
        # be rolled back from a rescue shell with a signed image that is known
        # good. `-n` means a re-run never replaces the first backup.
        sudo install -d /var/lib/polar/uki-backup
        for uki in /boot/EFI/Linux/*.efi; do
          [ -f "$uki" ] || continue
          sudo cp -an "$uki" /var/lib/polar/uki-backup/
        done
        sudo mkinitcpio -P

        # mkinitcpio rewrites the UKI, which drops the appended sbctl signature.
        # Sign every preset it produced, then read the signatures back. jq's
        # all() rejects both an unsigned file and a missing one (is_signed -1).
        uki_files=()
        for uki in /boot/EFI/Linux/arch-linux.efi /boot/EFI/Linux/arch-linux-fallback.efi; do
          [ -f "$uki" ] || continue
          uki_files+=("$uki")
        done
        if [ "${#uki_files[@]}" -eq 0 ]; then
          echo "ERROR: mkinitcpio produced no UKI under /boot/EFI/Linux."
          exit 1
        fi
        for uki in "${uki_files[@]}"; do
          sudo sbctl sign -s "$uki"
        done
        if ! sudo sbctl verify "${uki_files[@]}" --json 2>/dev/null |
          jq -e 'all(.[]; .is_signed == 1)' >/dev/null; then
          echo "ERROR: the rebuilt UKI is not signed, so Secure Boot will refuse it."
          echo "Sign it in a terminal, then reboot: sudo sbctl sign -s ${uki_files[0]}"
          exit 1
        fi
        echo "  Installed the Polar boot splash and signed the UKI"
      fi
    fi
  fi
fi # agent-pod guard: dotfile and .config symlinks

# The pod runs codebase-memory-mcp through a mise shim in ~/.local/bin. A shim
# resolves the tool version from ~/.config/mise at runtime, so the pod links the
# repo config there even though its other ~/.config entries stay image-owned.
if [ "$DOTS_MODE" = "agent-pod" ]; then
  link_entry "$DOTFILES_DIR/.config/mise" "$HOME/.config/mise" ".config/mise"
fi

# --- Install Homebrew packages (macOS) ---
# A failure must not abort the install: the host keeps its current packages.
# The prefix is admin-owned, so dots-brew runs brew as its owner when needed.
if [ "$DOTS_MODE" = "macos" ]; then
  if [ -x /opt/homebrew/bin/brew ] || [ -x /usr/local/bin/brew ] || command -v brew >/dev/null 2>&1; then
    echo ""
    echo "Installing Homebrew packages..."
    "$DOTFILES_DIR/bin/dots-brew" bundle --no-upgrade --file="$DOTFILES_DIR/packages/Brewfile" ||
      echo "  WARNING: brew bundle failed; check packages/Brewfile and the network"
  else
    echo "  Skipping Homebrew packages (brew not installed)"
  fi
fi

# --- Restore the Rex theme (macOS) ---
# Rex keeps imported themes only in its app preferences, as JSON in a data
# value, so .config/rex/themes.json is written back there and its first theme
# becomes the dark theme. Rex reads preferences at launch: quit it first.
if [ "$DOTS_MODE" = "macos" ] && [ -d /Applications/Rex.app ]; then
  echo ""
  echo "Restoring the Rex theme..."
  rex_themes="$DOTFILES_DIR/.config/rex/themes.json"
  defaults write com.superlogical.rex Workspace.customThemes -data "$(jq -c . "$rex_themes" | xxd -p | tr -d '\n')" &&
    defaults write com.superlogical.rex Workspace.darkThemeID -string "$(jq -r '.[0].id' "$rex_themes")" ||
    echo "  WARNING: could not restore the Rex theme"
fi

# --- Schedule the background update check ---
# dots-update --check writes the count that the prompt and Noctalia's updates
# widget read, so one scheduled run keeps both current. A host without the
# schedule still works: the readers show nothing while the cache is missing.
# Guarded like the dots-update link above, because a devcontainer has nothing to
# schedule into.
if [ "$DOTS_MODE" = "linux-host" ] || [ "$DOTS_MODE" = "macos" ]; then
  if [ "$DOTS_MODE" = "linux-host" ]; then
    echo ""
    echo "Scheduling the update check..."
    link_entry "$DOTFILES_DIR/.config/systemd/user/dots-update-check.service" \
      "$HOME/.config/systemd/user/dots-update-check.service" \
      ".config/systemd/user/dots-update-check.service"
    link_entry "$DOTFILES_DIR/.config/systemd/user/dots-update-check.timer" \
      "$HOME/.config/systemd/user/dots-update-check.timer" \
      ".config/systemd/user/dots-update-check.timer"
    # The timer owns the schedule. Enabling the service as well would add a
    # second, independent run at every login.
    queue_user_action enable dots-update-check.timer
    queue_user_action start dots-update-check.timer

    # The Claude Code usage pill reads the login the CLI stores but cannot
    # renew it itself; bin/claude-login-refresh explains why.
    echo ""
    echo "Scheduling the Claude Code login refresh..."
    link_entry "$DOTFILES_DIR/bin/claude-login-refresh" \
      "$LOCAL_BIN/claude-login-refresh" "~/.local/bin/claude-login-refresh"
    link_entry "$DOTFILES_DIR/.config/systemd/user/claude-login-refresh.service" \
      "$HOME/.config/systemd/user/claude-login-refresh.service" \
      ".config/systemd/user/claude-login-refresh.service"
    link_entry "$DOTFILES_DIR/.config/systemd/user/claude-login-refresh.timer" \
      "$HOME/.config/systemd/user/claude-login-refresh.timer" \
      ".config/systemd/user/claude-login-refresh.timer"
    queue_user_action enable claude-login-refresh.timer
    queue_user_action start claude-login-refresh.timer
  elif [ "$DOTS_MODE" = "macos" ]; then
    echo ""
    echo "Installing the update check LaunchAgent..."
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    plist="$HOME/Library/LaunchAgents/dev.dots.update-check.plist"
    # launchd does not expand $HOME, so the paths are written out. RunAtLoad
    # gives the first count of a session; StartInterval is the six-hour gap.
    cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.dots.update-check</string>
  <key>ProgramArguments</key>
  <array>
    <string>$HOME/.local/bin/dots-update</string>
    <string>--check</string>
  </array>
  <key>StartInterval</key>
  <integer>21600</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$HOME/Library/Logs/dots-update-check.log</string>
  <key>StandardErrorPath</key>
  <string>$HOME/Library/Logs/dots-update-check.log</string>
</dict>
</plist>
PLIST
    # bootout fails while the job is not loaded; bootstrap then loads the file
    # just written, so a re-run picks up changes instead of keeping the old job.
    launchctl bootout "gui/$(id -u)/dev.dots.update-check" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist" ||
      echo "  WARNING: could not load dev.dots.update-check"
  fi
fi

# --- mise tools ---
# One lockfile-pinned toolchain replaces asdf and the hand-written release
# downloads. Hosts get mise from the OS package manager (arch.txt/Brewfile);
# the devcontainer and agent pod get the pinned release binary because the
# image's PATH must not depend on a package having been installed.
MISE_BIN=""
if [ "$DOTS_MODE" = "devcontainer" ] || [ "$DOTS_MODE" = "agent-pod" ]; then
  MISE_REAL="$HOME/.local/lib/mise/mise"
  if [ ! -x "$MISE_REAL" ]; then
    echo ""
    echo "Installing mise 2026.12.11..."
    case "$UNAME_ARCH" in
    x86_64 | amd64)
      mise_asset="mise-v2026.12.11-linux-x64"
      mise_sha="5096d3136955bbb50a224aae8eb98672f2063600883ecde30a6e707215745b11"
      ;;
    arm64 | aarch64)
      mise_asset="mise-v2026.12.11-linux-arm64"
      mise_sha="c24e812a8f39eddf46f8587f4713e9cff0cbde0803227f68d7928bf0f6267235"
      ;;
    *)
      echo "  ERROR: unsupported architecture '$UNAME_ARCH' for mise" >&2
      exit 1
      ;;
    esac
    mkdir -p "$(dirname "$MISE_REAL")"
    mise_tmp="$(mktemp "$MISE_REAL.XXXXXX")"
    curl -fsSL -o "$mise_tmp" "https://github.com/jdx/mise/releases/download/v2026.12.11/$mise_asset" || {
      rm -f "$mise_tmp"
      echo "  ERROR: could not download mise" >&2
      exit 1
    }
    if [ "$(sha256_file "$mise_tmp")" != "$mise_sha" ]; then
      rm -f "$mise_tmp"
      echo "  ERROR: SHA-256 mismatch for $mise_asset" >&2
      exit 1
    fi
    chmod +x "$mise_tmp"
    mv "$mise_tmp" "$MISE_REAL"
  fi
  MISE_BIN="$MISE_REAL"
elif command -v mise >/dev/null 2>&1; then
  MISE_BIN="$(command -v mise)"
else
  echo "  WARNING: mise is not installed; install it and re-run install.sh"
fi

if [ -n "$MISE_BIN" ]; then
  case "$DOTS_MODE" in
  linux-host | macos)
    mise_tools=(erlang elixir "npm:@hyperlogue/r3" "github:home-operations/flate" "github:DeusData/codebase-memory-mcp")
    ;;
  devcontainer)
    mise_tools=("npm:@hyperlogue/r3" "github:home-operations/flate" "github:DeusData/codebase-memory-mcp")
    ;;
  agent-pod)
    mise_tools=("github:DeusData/codebase-memory-mcp")
    ;;
  esac
  echo ""
  echo "Installing mise tools..."
  # MISE_GLOBAL_CONFIG_FILE points mise at the repo config (and the lockfile
  # beside it). `locked = true` makes install use only the committed lockfile,
  # so refresh installs the pinned versions without rewriting the tracked
  # mise.lock (a dirty tree would block dots-update's pull). Updating pins is a
  # maintainer step: `mise lock --global` in a checkout where ~/.config/mise
  # links into the repo, then commit.
  # Erlang's wx/ODBC/Java bindings need extra system libs; skip them. Erlang
  # precedes Elixir because the Elixir build is tied to its OTP release.
  (cd "$HOME" &&
    KERL_CONFIGURE_OPTIONS="--without-wx --without-odbc --without-javac" \
      MISE_GLOBAL_CONFIG_FILE="$DOTFILES_DIR/.config/mise/config.toml" \
      "$MISE_BIN" install "${mise_tools[@]}")
  MISE_GLOBAL_CONFIG_FILE="$DOTFILES_DIR/.config/mise/config.toml" "$MISE_BIN" reshim

  # Symlink the generated shims into ~/.local/bin, which every mode has on
  # PATH, so bare tool names resolve without shell activation.
  mise_shims="$HOME/.local/share/mise/shims"
  if [ -d "$mise_shims" ]; then
    mkdir -p "$LOCAL_BIN"
    for shim in "$mise_shims"/*; do
      [ -x "$shim" ] || continue
      ln -sfn "$shim" "$LOCAL_BIN/$(basename "$shim")"
    done
  fi
fi

# --- Link omp (Oh My Pi) config ---
# ~/.omp/agent/ holds runtime state (agent.db, sessions/, memories/) alongside
# authored config, so individual entries are linked rather than the directory.
# merge-config.py is deliberately absent: install.sh invokes it from
# $DOTFILES_DIR, and omp never reads it from the agent dir.
echo ""
echo "Linking omp config..."

# The overlay this mode bakes into config.yml, if any (see the block after this
# loop). Only the devcontainer and the agent pod ship one; everywhere else
# config.yml is linked like any other entry. The agent image deliberately ships
# no omp config overlay of its own, so the pod's comes from this clone.
CONFIG_OVERLAY=""
if [ "$DOTS_MODE" = "agent-pod" ] && [ -f "$DOTFILES_DIR/.omp/config-agent-pod.yml" ]; then
  CONFIG_OVERLAY="$DOTFILES_DIR/.omp/config-agent-pod.yml"
elif [ "$DOTS_MODE" = "devcontainer" ] && [ -f "$DOTFILES_DIR/.omp/config-devcontainer.yml" ]; then
  CONFIG_OVERLAY="$DOTFILES_DIR/.omp/config-devcontainer.yml"
fi

# The lean agent-pod profile links only the authored config the pod runs on:
# config-devcontainer.yml and skills/ belong to the laptop and devcontainer
# installs; the pod's skills/ is narrowed to the agent-workflow skills linked
# after the loop. WATCHDOG.md is linked in both modes. mcp.json is linked in
# both modes: the codebase-memory server is how the pod's agent learns the
# ticket's repo, and the other two are hosted (context7, gh_grep).
if [ "$DOTS_MODE" = "agent-pod" ]; then
  omp_entries=(config.yml mcp.json AGENTS.md PERSONALITY.md WATCHDOG.md TITLE_SYSTEM.md agents extensions model-instructions rules themes)
else
  omp_entries=(config.yml config-devcontainer.yml mcp.json AGENTS.md PERSONALITY.md WATCHDOG.md TITLE_SYSTEM.md agents extensions model-instructions rules skills themes)
fi

for entry in "${omp_entries[@]}"; do
  # config.yml is baked with this mode's overlay merged in, not symlinked (see
  # the block after this loop): the devcontainer merges config-devcontainer.yml,
  # the agent pod config-agent-pod.yml.
  if [ "$entry" = "config.yml" ] && [ -n "$CONFIG_OVERLAY" ]; then
    continue
  fi
  link_entry "$DOTFILES_DIR/.omp/$entry" "$OMP_AGENT_DIR/$entry" "~/.omp/agent/$entry"
done

# The source is RULES.global.md, not RULES.md: omp also reads RULES.md from the
# nearest project .omp/, so a source file named RULES.md in this repo would load
# twice in dots sessions. The installed path stays ~/.omp/agent/RULES.md, which
# every other repo still loads.
link_entry "$DOTFILES_DIR/.omp/RULES.global.md" "$OMP_AGENT_DIR/RULES.md" "~/.omp/agent/RULES.md"

# The pod's agent-tier config names the agent-workflow skills, so the lean
# profile links those individually instead of the whole skills/ dir: implement
# and land run the ticket, and writing-prose holds the plain-prose rules for
# commit and PR prose. The pod parks hitl tickets and writes no tickets, so
# to-tickets and the hitl-only skills stay out.
if [ "$DOTS_MODE" = "agent-pod" ]; then
  # The depth-1 sweep above cannot reach a skill link, so a link left by an
  # older pod is cleared here before the loop relinks.
  stale_skill="$OMP_AGENT_DIR/skills/walkthrough"
  if [ -L "$stale_skill" ] && [ ! -e "$stale_skill" ]; then
    echo "  Removing stale link $stale_skill (source gone)"
    rm -f "$stale_skill"
  fi
  for skill in implement land writing-prose; do
    link_entry "$DOTFILES_DIR/.omp/skills/$skill" "$OMP_AGENT_DIR/skills/$skill" "~/.omp/agent/skills/$skill"
  done
fi

# Fixed path to the workflow map, independent of where the repo is cloned; it
# is linked for the human reader.
link_entry "$DOTFILES_DIR/docs/agent-workflow.html" "$OMP_AGENT_DIR/agent-workflow.html" "~/.omp/agent/agent-workflow.html"

# --- Bake the mode's overlay into config.yml ---
# The agent pod's Kelos entrypoint exports PI_CONFIG_FILES and passes
# `--config $HOME/.omp/agent/config.yml`, which ranks this merged file above
# the cloned repo's .omp/config.yml; the image deliberately ships no overlay of
# its own. The devcontainer session launches omp directly and reads the merged
# file as its default config. Deep-merge the overlay into config.yml at install
# time in both modes so neither depends on an env var being inherited. Arrays
# replace wholesale (documented in the overlays' own headers), matching
# PI_CONFIG_FILES's merge semantics exactly. On the pod a failed merge aborts:
# an unattended run cannot fall back to a restrictive approvalMode. Elsewhere it
# falls back to a plain symlink of the base config.yml.
#
# pyyaml is acquired by import first, install second: it is often already
# importable (in which case no network is touched), and the two pip spellings
# cover the distros whose pip predates --break-system-packages (it needs
# pip >= 23.0.1, and macOS's system python3 has an older one - without the
# fallback the pod would silently lose its whole overlay).
if [ -n "$CONFIG_OVERLAY" ]; then
  echo ""
  echo "Baking $(basename "$CONFIG_OVERLAY") into config.yml..."
  if command -v python3 >/dev/null 2>&1 &&
    { python3 -c "import yaml" >/dev/null 2>&1 ||
      python3 -m pip install --quiet --user --break-system-packages pyyaml >/dev/null 2>&1 ||
      python3 -m pip install --quiet --user pyyaml >/dev/null 2>&1; } &&
    python3 "$DOTFILES_DIR/.omp/merge-config.py" \
      "$DOTFILES_DIR/.omp/config.yml" \
      "$CONFIG_OVERLAY" \
      "$OMP_AGENT_DIR/config.yml"; then
    echo "  Wrote merged config.yml"
  elif [ "$DOTS_MODE" = "agent-pod" ]; then
    echo "  ERROR: could not merge $(basename "$CONFIG_OVERLAY") into config.yml" >&2
    exit 1
  else
    echo "  WARNING: merge failed (python3/pyyaml unavailable?) - falling back to plain config.yml symlink"
    echo "  ($(basename "$CONFIG_OVERLAY") will NOT apply - approvalMode stays restrictive until python3/pyyaml"
    echo "  is available and install.sh is re-run)"
    link_entry "$DOTFILES_DIR/.omp/config.yml" "$OMP_AGENT_DIR/config.yml" "~/.omp/agent/config.yml"
  fi
fi

# --- Link the unattended system-prompt addendum (agent pod only) ---
# omp appends ~/.omp/agent/APPEND_SYSTEM.md to the main session's system prompt
# when --append-system-prompt is absent (omp 18.8.7 resolves the append file by
# auto-discovery: <agentDir>/APPEND_SYSTEM.md), so the addendum is installed
# under the discovered name rather than passed on the pod's command line - the
# image passes none. Linked, not copied: it is authored config.
if [ "$DOTS_MODE" = "agent-pod" ]; then
  link_entry "$DOTFILES_DIR/.omp/APPEND_SYSTEM-agent-pod.md" "$OMP_AGENT_DIR/APPEND_SYSTEM.md" "~/.omp/agent/APPEND_SYSTEM.md"
fi

# --- Link cc-safety-net policy ---
# Policy file is declarative and never overwritten at runtime — safe to symlink.
# strict preset: fail-closed on unparseable commands. Other fields default per docs.
echo ""
echo "Linking cc-safety-net policy..."

CCSN_DIR="$HOME/.cc-safety-net"
mkdir -p "$CCSN_DIR"
ln -sfn "$DOTFILES_DIR/.cc-safety-net/policy.json" "$CCSN_DIR/policy.json"
echo "  Linked ~/.cc-safety-net/policy.json"

# --- Install omp (Linux hosts and devcontainers) ---
# The binary install.sh manages lives at $OMP_REAL, outside ~/.local/bin: on
# Linux hosts and devcontainers ~/.local/bin/omp is the sandbox wrapper symlink,
# so the two roles need separate paths. An older install kept the binary at
# ~/.local/bin/omp, so a real file there is migrated once. A host whose omp
# comes from an image or the OS keeps that binary untouched. Updating is left to
# omp's own updater; install.sh never patches the binary.
if [ "$DOTS_MODE" = "linux-host" ] || [ "$DOTS_MODE" = "devcontainer" ]; then
  if [ -x "$OMP_REAL" ]; then
    :
  elif [ -f "$LOCAL_BIN/omp" ] && [ ! -L "$LOCAL_BIN/omp" ]; then
    echo ""
    echo "Migrating ~/.local/bin/omp to $OMP_REAL..."
    mkdir -p "$(dirname "$OMP_REAL")"
    mv "$LOCAL_BIN/omp" "$OMP_REAL"
    chmod +x "$OMP_REAL"
  else
    omp_elsewhere="$(find_omp_binary || true)"
    if [ -n "$omp_elsewhere" ]; then
      echo ""
      echo "  Leaving $omp_elsewhere alone: not installed by this script, managed outside ~/.local/lib/omp"
    else
      case "$UNAME_ARCH" in
      x86_64) omp_arch="x64" ;;
      aarch64 | arm64) omp_arch="arm64" ;;
      *) omp_arch="" ;;
      esac
      if [ -n "$omp_arch" ]; then
        echo ""
        echo "Installing omp..."
        mkdir -p "$(dirname "$OMP_REAL")"
        curl -fsSL -o "$OMP_REAL" \
          "https://github.com/can1357/oh-my-pi/releases/latest/download/omp-linux-$omp_arch"
        chmod +x "$OMP_REAL"
      else
        echo "  Skipping omp: unsupported arch $UNAME_ARCH"
      fi
    fi
  fi
fi

# --- Install the sandboxed omp wrapper (Linux hosts, devcontainers, and macOS hosts) ---
# The wrapper runs omp as the sandboxed agent identity on plain Linux hosts
# (bubblewrap) and macOS hosts (Seatbelt/sandbox-exec), and in Coder
# devcontainers, which get ~/.config/omp-agent from Coder user secrets.
# The agent pod stays excluded: it runs headless omp
# with a baked identity and an image-owned toolchain. The wrapper owns
# ~/.local/bin/omp itself; an excluded environment leaves a real or
# image-provided omp there and only removes a symlink that points back at this
# repo's wrapper.
#
# Older installs used ~/.local/bin/sandbox/omp; remove that directory so PATH
# and `command -v omp` match the new layout.
rm -f "$LOCAL_BIN/sandbox/omp"
rmdir "$LOCAL_BIN/sandbox" 2>/dev/null || true

if [ "$DOTS_MODE" != "agent-pod" ]; then
  if [ "$DOTS_MODE" = "macos" ] && [ ! -x "$OMP_REAL" ] &&
    [ -f "$LOCAL_BIN/omp" ] && [ ! -L "$LOCAL_BIN/omp" ]; then
    echo "Migrating ~/.local/bin/omp to $OMP_REAL..."
    mkdir -p "$(dirname "$OMP_REAL")"
    mv "$LOCAL_BIN/omp" "$OMP_REAL"
    chmod +x "$OMP_REAL"
  elif [ -x "$OMP_REAL" ] && [ -f "$LOCAL_BIN/omp" ] && [ ! -L "$LOCAL_BIN/omp" ]; then
    rm -f "$LOCAL_BIN/omp"
  fi
  link_entry "$DOTFILES_DIR/bin/omp-sandbox" "$LOCAL_BIN/omp" "~/.local/bin/omp"
  link_entry "$DOTFILES_DIR/bin/ompweb-sandbox" "$LOCAL_BIN/ompweb-sandbox" "~/.local/bin/ompweb-sandbox"
  if [ "$DOTS_MODE" = "macos" ]; then
    omp_path=$(command -v omp 2>/dev/null || true)
    if [ -n "$omp_path" ] &&
      [ "$(readlink -f "$omp_path" 2>/dev/null)" != "$(readlink -f "$DOTFILES_DIR/bin/omp-sandbox")" ]; then
      echo "  WARNING: omp on PATH resolves to $omp_path, not ~/.local/bin/omp; the sandbox wrapper is shadowed (check ~/.zprofile PATH order)"
    fi
  fi
else
  if [ -L "$LOCAL_BIN/omp" ] && [ "$(readlink -f "$LOCAL_BIN/omp" 2>/dev/null)" = "$DOTFILES_DIR/bin/omp-sandbox" ]; then
    rm -f "$LOCAL_BIN/omp"
    echo "  Removed ~/.local/bin/omp (sandbox wrapper is not used here)"
  fi
fi

# --- Agent forge identities (plain Linux and macOS hosts) ---
# The sandbox reads the agents' GitHub and Forgejo credentials from
# ~/.config/omp-agent. Only a person can create the accounts and tokens, so the
# wizard runs only when a terminal is attached; the scheduled update check runs
# install.sh without one and only prints the hint.
if [ "$DOTS_MODE" = "linux-host" ] || [ "$DOTS_MODE" = "macos" ]; then
  agent_config_dir="${OMP_AGENT_CONFIG_DIR:-$HOME/.config/omp-agent}"
  if [ ! -f "$agent_config_dir/config.json" ]; then
    if [ -t 0 ] && [ -t 1 ]; then
      printf '  Agent forge identities are not set up. Run the setup wizard now? [y/N] '
      read -r reply
      case "$reply" in
      [yY]*) "$DOTFILES_DIR/bin/agent-forge-setup" || echo "  WARNING: agent-forge-setup did not finish; rerun it any time" ;;
      *) echo "  Skipped: run $DOTFILES_DIR/bin/agent-forge-setup to give agents their own forge accounts" ;;
      esac
    else
      echo "  Agent forge identities are not set up: run $DOTFILES_DIR/bin/agent-forge-setup"
    fi
  fi
fi

# --- Install omp plugins ---
# omp npm plugins installed into ~/.omp/plugins/. omp's plugin state is runtime-
# managed (package.json + bun.lock + omp-plugins.lock.json), so we run the
# installer rather than committing a manifest. Each plugin is installed only
# when its spec is absent from bun.lock; --force is not used so a converge run
# never re-resolves a plugin that is already installed. `--refresh` re-resolves
# and reinstalls the installed plugins.
# cc-safety-net: PreToolUse hook blocking destructive commands (rm -rf, git reset --hard,
# git push --force, etc.) and secret-file reads (~/.ssh/*, .env, ~/.aws, …). Strict
# preset: set CC_SAFETY_NET_LEVEL=strict in the environment (e.g. .zshenv) — check the
# cc-safety-net docs for the canonical pinning method before adding it.
# neuralwatt: our own omp plugin (TomGrozev/omp-neuralwatt), which replaced
# @aliou/pi-neuralwatt and the published @mikefreno/omp-neuralwatt port.
OMP_PLUGINS=(cc-safety-net "https://github.com/TomGrozev/omp-neuralwatt")

# Resolve the real binary explicitly: ~/.local/bin/omp may be the sandbox
# wrapper, and running the plugin installer inside the sandbox would write to
# the read-only ~/.local mount it also provides.
OMP_BIN=""
if [ -x "$OMP_REAL" ]; then
  OMP_BIN="$OMP_REAL"
else
  omp_candidate="$(find_omp_binary || true)"
  if [ -n "$omp_candidate" ]; then
    OMP_BIN="$omp_candidate"
  fi
fi

omp_plugins_lock="$HOME/.omp/plugins/bun.lock"
if [ -n "$OMP_BIN" ]; then
  for plugin in "${OMP_PLUGINS[@]}"; do
    if [ "$REFRESH" = false ] && [ -f "$omp_plugins_lock" ] &&
      grep -Fq "$plugin" "$omp_plugins_lock"; then
      echo "  $plugin plugin already installed, skipping"
      continue
    fi
    echo ""
    # omp refuses a plain install of an installed plugin, so --force is the
    # only way to re-resolve the npm release or the fork branch head on refresh.
    if [ "$REFRESH" = true ] && [ -f "$omp_plugins_lock" ]; then
      echo "Updating $plugin plugin for omp..."
      "$OMP_BIN" install --force "$plugin"
    else
      echo "Installing $plugin plugin for omp..."
      "$OMP_BIN" install "$plugin"
    fi
  done
fi


# --- Point r3 at the shared review server ---
# mise installs r3 (npm:@hyperlogue/r3 in .config/mise/config.toml) on every
# mode except the agent pod, which runs no review pages. One r3 server serves
# every machine, so this config makes the CLI a client of r3.theg.house rather
# than a per-workspace server. R3_URL is r3's own backend override, resolved as
# R3_URL > nearest .r3.json backendUrl > user backendUrl > a local server. A
# shell that exports R3_URL therefore needs no config; backendUrl is set for the
# tools that do not inherit the variable. The call edits local config even
# while R3_URL is set, so it needs no network.
if [ "$DOTS_MODE" != "agent-pod" ] && command -v r3 >/dev/null 2>&1; then
  R3_BACKEND_URL="${R3_URL:-https://r3.theg.house}"
  if r3 config set backendUrl "$R3_BACKEND_URL" >/dev/null 2>&1; then
    echo "  r3 backend: $R3_BACKEND_URL"
  else
    echo "  WARNING: could not set r3 backendUrl to $R3_BACKEND_URL"
    echo "  (run: r3 config set backendUrl $R3_BACKEND_URL)"
  fi
fi

# --- Install agent skills (omp) ---
# Skills install into ~/.agents/skills/, which omp exposes via its
# config.yml `skills.customDirectories`.
# `skills add -a universal` targets that shared directory agent-agnostically.
# Matt Pocock engineering skills. `implement`, `to-tickets` and `implement-spec`
# are excluded from MATT_POCOCK_SKILLS because local variants live in .omp/skills
# (→ ~/.omp/agent/skills). Even so, `skills add` pulls the whole mattpocock/skills
# repo, which also ships those three; they would shadow the local variants, so
# they are removed after the install (see below).
MATT_POCOCK_SKILLS=(
  code-review
  codebase-design
  diagnosing-bugs
  domain-modeling
  grilling
  improve-codebase-architecture
  pr
  prototype
  research
  retro
  setup-matt-pocock-skills
  tdd
  to-questionnaire
  to-spec
  triage
  wayfinder
  wizard
  writing-for-agents
)

# Lean agent-pod profile: it installs only the Matt Pocock skills an unattended
# ticket run cites (tdd, code-review, pr for land's PR path, domain-modeling for
# implement's ADRs); the rest are laptop-side work skills. The two design skills
# below come from other repos and are installed in both modes.
if [ "$DOTS_MODE" = "agent-pod" ]; then
  MATT_POCOCK_SKILLS=(tdd code-review pr domain-modeling)
fi

# diagram-design and its geometry script are fetched from the same pinned
# commit, so a fresh install and a refresh get identical files.
DIAGRAM_DESIGN_COMMIT="f2013f5efdaedc65706aaf4fecedce7687c1223e"

# --- Link the diagram-design profile ---
# A profile is a full style guide kept outside the skill install, so an update of
# the skill cannot erase it. The install step below copies it into the installed
# working copy; that copy is what suppresses the skill's first-run style question.
# Only nord.md is linked, so profiles saved for other clients stay off this repo.
link_entry "$DOTFILES_DIR/.diagram-design/profiles/nord.md" \
  "$HOME/.diagram-design/profiles/nord.md" ".diagram-design/profiles/nord.md"

skills_dir="$HOME/.agents/skills"
skills_stamp="$CACHE_DIR/skills-stamp"
# The stamp covers the wanted skill list, the pinned diagram-design commit and
# the nord profile, so a converge run skips the network unless one changed.
skills_hash="$(sha256_text "$DOTS_MODE|${MATT_POCOCK_SKILLS[*]}|$DIAGRAM_DESIGN_COMMIT|$(sha256_file "$DOTFILES_DIR/.diagram-design/profiles/nord.md" 2>/dev/null || true)")"
skills_install=true
if [ "$REFRESH" = false ] && [ -f "$skills_stamp" ] &&
  [ "$(sed -n 1p "$skills_stamp" 2>/dev/null || true)" = "$skills_hash" ]; then
  skills_install=false
  for skill in "${MATT_POCOCK_SKILLS[@]}" conventional-commit frontend-design apple-design diagram-design; do
    [ -d "$skills_dir/$skill" ] || skills_install=true
  done
  if [ "$DOTS_MODE" != "agent-pod" ]; then
    [ -d "$skills_dir/security-review" ] || skills_install=true
  fi
  [ -f "$skills_dir/diagram-design/scripts/verify-geometry.py" ] || skills_install=true
fi

if command -v npm &>/dev/null; then
  if [ "$skills_install" = true ]; then
    echo ""
    echo "Installing skills..."
    # Each `skills add` refreshes only the skill it names, so a failed download
    # leaves the previously installed skills in place instead of an empty dir.
    echo "  Installing Matt Pocock engineering skills..."
    matt_pocock_skill_args=()
    for skill in "${MATT_POCOCK_SKILLS[@]}"; do
      matt_pocock_skill_args+=(-s "$skill")
    done
    npx skills add mattpocock/skills "${matt_pocock_skill_args[@]}" -a universal -y -g

    echo "  Removing bundled upstream implement, to-tickets and implement-spec (local variants shadow them)..."
    rm -rf "$skills_dir/implement" "$skills_dir/to-tickets" "$skills_dir/implement-spec" || true
    if [ -d "$skills_dir/implement" ] || [ -d "$skills_dir/to-tickets" ] || [ -d "$skills_dir/implement-spec" ]; then
      echo "  WARNING: failed to remove upstream implement/to-tickets/implement-spec; local variants may be shadowed"
    fi

    echo "  Installing conventional-commit skill..."
    npx skills add https://github.com/github/awesome-copilot --skill conventional-commit -a universal -y -g

    # Installed in the agent pod too: a pod handed a UI ticket should be able to
    # reach them. They stay invisible in the pod until the agent image's own
    # skills.includeSkills allowlist (TomGrozev/devcontainers,
    # images/agent/agent.yml) names them.
    echo "  Installing frontend-design skill..."
    npx skills add https://github.com/anthropics/skills --skill frontend-design -a universal -y -g

    echo "  Installing apple-design skill..."
    npx skills add https://github.com/emilkowalski/skills --skill apple-design -a universal -y -g

    # The local writing-prose skill runs the avoid-ai-writing-detector npm
    # package as its prose gate; `npx` fetches it at gate time, so no install
    # is needed.

    # The r3 review loop runs on the laptop only, so its tools install with the
    # r3 executable above, not in the pod.
    if [ "$DOTS_MODE" != "agent-pod" ]; then
      # Pre-PR security review of a diff (Apache-2.0), for interactive sessions only.
      echo "  Installing security-review skill..."
      npx skills add getsentry/skills --skill security-review -a universal -y -g
    fi

    # Diagram design (MIT) draws the diagram of an r3 review page. Installing
    # the skill writes a pristine references/style-guide.md, so the `nord`
    # profile is copied over it afterwards. A leading profile header in that
    # file marks the guide as customized, which skips the first-run style
    # question in every repository without a `.diagram-design` marker (see the
    # skill's references/profiles.md, "Resolve without a valid marker").
    echo "  Installing diagram-design skill..."
    npx skills add "https://github.com/cathrynlavery/diagram-design/tree/$DIAGRAM_DESIGN_COMMIT" \
      --skill diagram-design -a universal -y -g

    # `npx skills add` ships the skill's other scripts but not this one. The
    # guide runs it to check the diagram's geometry (label masks, connectors,
    # ports), so fetch it from the same pinned commit. It imports only the
    # standard library, so it needs no sibling.
    diagram_scripts="$skills_dir/diagram-design/scripts"
    if [ -d "$diagram_scripts" ]; then
      diagram_geometry="$diagram_scripts/verify-geometry.py"
      if curl -fsSL -o "$diagram_geometry.tmp" \
        "https://raw.githubusercontent.com/cathrynlavery/diagram-design/$DIAGRAM_DESIGN_COMMIT/scripts/verify-geometry.py"; then
        mv "$diagram_geometry.tmp" "$diagram_geometry"
        echo "  Installed diagram-design geometry check"
      else
        rm -f "$diagram_geometry.tmp"
        echo "  WARNING: could not download the diagram-design geometry check"
      fi
    else
      echo "  WARNING: diagram-design scripts directory is missing"
    fi

    printf '%s\n' "$skills_hash" >"$skills_stamp"
  else
    echo ""
    echo "  Agent skills already current, skipping"
  fi
else
  echo "  npm not found. Install Node.js to install agent skills."
fi

diagram_profile="$HOME/.diagram-design/profiles/nord.md"
diagram_guide="$skills_dir/diagram-design/references/style-guide.md"
if [ -f "$diagram_profile" ] && [ -d "$(dirname "$diagram_guide")" ]; then
  if ! cmp -s "$diagram_profile" "$diagram_guide"; then
    cp "$diagram_profile" "$diagram_guide"
    echo "  Selected diagram-design profile nord"
  fi
else
  echo "  WARNING: could not select the nord profile for diagram-design"
fi

# Rex's agent skill teaches omp the `rex` CLI (sessions, splits, `rex open`).
# omp counts as "pi" to Rex, and its skill lands in ~/.agents/skills; run it
# after the skill install so a reinstall does not race it. Pi has no hooks, so
# only the skill is installed. Hosts with rex get it; the devcontainer owns its
# own rex and the agent pod has none.
if { [ "$DOTS_MODE" = "linux-host" ] || [ "$DOTS_MODE" = "macos" ]; } && command -v rex &>/dev/null; then
  echo "  Installing Rex skill..."
  rex skill setup --agent pi || echo "  WARNING: rex skill setup failed"
fi

flush_user_actions

echo ""
echo "✅ Done! Restart your shell or run: source ~/.zshrc"
