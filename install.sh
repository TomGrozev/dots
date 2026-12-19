#!/bin/bash

# Dotfiles install script
# Symlinks dotfiles from ~/dotfiles to ~ and installs plugins and tools.

set -e

DOTFILES_DIR="$(cd "$(dirname "$0")" && pwd)"
ZSH_CUSTOM="${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}"
LOCAL_BIN="$HOME/.local/bin"
# The real omp binary lives outside ~/.local/bin: on a Linux host or
# devcontainer that path is the sandbox wrapper symlink, so every install step
# addresses the binary directly. `omp update` rewrites this tree in place.
OMP_REAL="$HOME/.local/lib/omp/omp"
OMP_AGENT_DIR="$HOME/.omp/agent"

# Host platform detection (reused by the binary install blocks below).
UNAME_OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
UNAME_ARCH="$(uname -m)"

# AGENT_POD=true selects the lean profile for an agent pod: a disposable
# container that clones this repo at runtime and runs
# `AGENT_POD=true bash install.sh` from the clone (kelos_entrypoint.sh in
# TomGrozev/devcontainers). The pod's image already carries omp, node/npm, git,
# gh, zsh and the CLI tools (miao, miao-server, zellij, nvim, yazi, …), so
# the sections that install a shell (oh-my-zsh, p10k) or the interactive
# workspace wiring (dotfile and ~/.config symlinks, Zellij WASM plugins, r3,
# the captain-miao dashboard) are skipped here: the
# clone exists only to supply the authored agent config under ~/.omp/agent.
# Binary installs the image does NOT ship still run — each is guarded by its own
# presence check, so one install path serves the laptop, the devcontainer and
# the pod. The image ships no omp config of its own — no PI_CONFIG_FILES
# overlay, no config.yml, no APPEND_SYSTEM.md — so everything unattended-
# specific arrives from this clone: this mode bakes .omp/config-agent-pod.yml
# into config.yml (same mechanism as the devcontainer bake below, different
# overlay) and links .omp/APPEND_SYSTEM-agent-pod.md as the append-to-system-
# prompt file omp auto-discovers. The pod's git identity, signing key, GitHub
# token and co-author trailer are baked from the read-only ~/.config/omp-agent/
# secret (the host's layout) rather than the human's key and remote.
# Unset, or any value other than "true", keeps the full install below unchanged.
AGENT_POD="${AGENT_POD:-false}"

mkdir -p "$OMP_AGENT_DIR" "$LOCAL_BIN"
# ~/.config only ever receives the symlinks and installs the lean profile skips,
# so it does not create it. ~/.local/bin is different: the pod still gets the
# codebase-memory-mcp binary there.
if [ "$AGENT_POD" != "true" ]; then
  mkdir -p "$HOME/.config"
fi

# --- Helpers ---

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
  local name email github_fpr forgejo_fpr fj_host fj_ssh_host fj_user fj_email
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
  fj_ssh_host=$(pod_json_value "$config_file" forgejo.sshHost)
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
    [ -n "$fj_ssh_host" ] && wiring_args+=(--forgejo-ssh-host "$fj_ssh_host")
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
# Runs first because everything below assumes git, curl and zsh exist. Only on
# Arch hosts: the Mac, the devcontainers and the agent pods get their tools
# elsewhere (Homebrew / the image). --needed makes re-runs skip installed packages.
# hyprland and hyprtoolkit are listed even though hyprpm and hyprpolkitagent pull
# them in: --needed never upgrades a package that only ever arrived as a
# dependency, so the next hyprgraphics or aquamarine soname bump would break the
# transaction on an out-of-date system.
if [ -f /etc/arch-release ] && [ "$AGENT_POD" != "true" ]; then
  echo ""
  echo "Installing Arch packages..."
  # One password prompt here covers every root step in this script.
  prime_sudo

  # Rex (rex in packages/arch.txt) comes from Superlogical's own signed pacman
  # repository, set up the way their installer does it:
  # https://www.superlogical.com/rex/docs/linux/installation
  # The repo's keys are trusted once here; a later rex-keyring package rotates
  # them. rex.conf is written only after the keys are trusted, because its
  # presence is what marks this setup done.
  if [ ! -f /etc/pacman.d/rex.conf ]; then
    echo "  Adding the Rex pacman repository..."
    rex_key="$(mktemp)"
    rex_gnupg="$(mktemp -d)"
    curl -fsSL https://pkgs.superlogical.com/rex/keys/rex.asc -o "$rex_key"
    # The first fingerprint after each non-revoked pub line is a key to trust.
    rex_fprs="$(gpg --homedir "$rex_gnupg" --show-keys --with-colons "$rex_key" |
      awk -F: '$1 == "pub" { want = ($2 != "r") } $1 == "fpr" && want { print $10; want = 0 }')"
    if [ -z "$rex_fprs" ]; then
      echo "  ERROR: no usable key in https://pkgs.superlogical.com/rex/keys/rex.asc" >&2
      exit 1
    fi
    sudo pacman-key --init
    sudo pacman-key --add "$rex_key"
    for fpr in $rex_fprs; do
      sudo pacman-key --lsign-key "$fpr"
    done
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

  sudo pacman -S --needed --noconfirm - <"$DOTFILES_DIR/packages/arch.txt"

  # AUR packages go through yay; bootstrap it from the prebuilt yay-bin when absent.
  if ! command -v yay &>/dev/null; then
    echo "  Bootstrapping yay..."
    yay_build="$(mktemp -d)"
    git clone --quiet --depth=1 https://aur.archlinux.org/yay-bin.git "$yay_build"
    (cd "$yay_build" && makepkg -si --noconfirm)
    rm -rf "$yay_build"
  fi
  yay -S --needed --noconfirm - <"$DOTFILES_DIR/packages/aur.txt"

  # The personal Rex server: a per-user rex.socket plus lingering, so it starts
  # at boot and Rex clients find it. Safe to rerun. /usr/bin/rex is named because
  # the units point at whichever binary runs this, and an older manual install in
  # ~/.local/bin would win on PATH. Needs a user systemd, which a chroot lacks.
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    /usr/bin/rex server install
  fi
fi

# --- GTK / icon theming (Arch desktop only) ---
# Same guards as the other desktop-only blocks: macOS, devcontainers, agent
# pods and headless hosts have no GTK session to theme. gsettings writes the
# user's dconf database; xsettings portals and GTK apps pick the values up.
if [ -f /etc/arch-release ] &&
  [ "${DEVCONTAINER:-}" != "true" ] &&
  [ "$AGENT_POD" != "true" ] &&
  [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] &&
  command -v gsettings >/dev/null 2>&1; then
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
    papirus-folders -C nordic --theme Papirus-Dark
  fi
fi

# --- OpenWhispr + Soniox proxy (Linux desktop only) ---
# Soniox ships no Linux desktop app (its installers are macOS/Windows only), so
# the dictation UI here is OpenWhispr. OpenWhispr's Custom provider speaks the
# OpenAI /v1/audio/transcriptions shape, while Soniox's API is job-based async
# (upload → create → poll → fetch); openwhispr-soniox-proxy translates between
# the two on localhost. Skipped on macOS (official Soniox app), in devcontainers
# and agent pods (no audio stack), and on headless Linux hosts.
if [ "$UNAME_OS" = "linux" ] &&
  [ "${DEVCONTAINER:-}" != "true" ] &&
  [ "$AGENT_POD" != "true" ] &&
  [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  echo ""
  echo "Installing OpenWhispr + Soniox proxy..."

  if [ -f /etc/arch-release ]; then
    # AUR-only package: yay was bootstrapped by the Arch block above.
    yay -S --needed --noconfirm openwhispr-bin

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
      systemctl --user daemon-reload
      systemctl --user enable openwhispr-soniox-proxy.service
      # Restart (not just start) so a re-run picks up source edits.
      systemctl --user restart openwhispr-soniox-proxy.service
      echo "  Proxy listening on http://127.0.0.1:8788"
    else
      echo "  WARNING: systemctl not found; start the proxy manually with:"
      echo "    (cd \"$HOME/.config/openwhispr-soniox-proxy\" && bun run src/server.ts)"
    fi
  else
    echo "  Skipping OpenWhispr + Soniox proxy: only the Arch package is automated"
  fi
fi

# --- Install Oh My Zsh ---
# Skipped in AGENT_POD mode: the pod's image ships its own shell.
if [ "$AGENT_POD" != "true" ]; then
  echo ""
  echo "Installing Oh My Zsh..."

  if [ -d "$HOME/.oh-my-zsh" ]; then
    echo "  Oh My Zsh already installed, skipping"
  else
    echo "  Installing Oh My Zsh..."
    curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh | sh -s -- --unattended
  fi

  # --- Install Oh My Zsh plugins ---
  echo ""
  echo "Installing Oh My Zsh plugins..."

  plugins=(
    "zsh-users/zsh-syntax-highlighting"
    "zsh-users/zsh-autosuggestions"
    "MichaelAquilina/zsh-you-should-use"
    "fdellwing/zsh-bat"
    "Aloxaf/fzf-tab"
  )

  for plugin in "${plugins[@]}"; do
    plugin_name=$(basename "$plugin")
    plugin_dir="$ZSH_CUSTOM/plugins/$plugin_name"

    if [ -d "$plugin_dir" ]; then
      echo "  $plugin_name already installed, updating..."
      (cd "$plugin_dir" && git pull --quiet)
    else
      echo "  Installing $plugin_name..."
      git clone --quiet "https://github.com/$plugin" "$plugin_dir"
    fi
  done

  # --- Install Powerlevel10k theme ---
  echo ""
  echo "Installing Powerlevel10k theme..."

  p10k_dir="$ZSH_CUSTOM/themes/powerlevel10k"

  if [ -d "$p10k_dir" ]; then
    echo "  Powerlevel10k already installed, updating..."
    (cd "$p10k_dir" && git pull --quiet)
  else
    echo "  Installing Powerlevel10k..."
    git clone --quiet --depth=1 "https://github.com/romkatv/powerlevel10k.git" "$p10k_dir"
  fi
fi # AGENT_POD guard: shell installs (oh-my-zsh, its plugins, p10k)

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
)
# omp plugins whose install block has been replaced: deregister each so omp
# prunes its own state (node_modules link + omp-plugins.lock.json); the
# filesystem removals below are the fallback. `uninstall` exits 1 when the
# plugin is already gone, hence the swallowed status.
obsolete_plugins=(
  pi-voice-stt                # removed 6f153196
  "@mikefreno/omp-neuralwatt" # superseded by the TomGrozev fork spec (see OMP_PLUGINS)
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
    "$omp_uninstall" plugin uninstall "$plugin" &>/dev/null || true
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
rmdir "$HOME/.omp/plugins/node_modules/@mikefreno" 2>/dev/null || true

# --- Bake the agent pod git identity ---
# Runs before the (skipped) dotfile wiring below and only for a pod: the pod's
# identity, signing key, token and co-author trailer come from the mounted
# secret, never from this repo's .gitconfig.
if [ "$AGENT_POD" = "true" ]; then
  echo ""
  echo "Baking the agent pod git identity..."
  bake_agent_pod_git
fi

# --- Symlink dotfiles ---
# Skipped in AGENT_POD mode: the pod's image owns the shell/dotfile wiring, and
# the pod must not take this repo's git identity. `.gitconfig` carries the
# human's user.name/user.email and `commit.gpgsign = true` against a signing key
# that exists only on the laptop; the pod bakes its own git config instead (see
# the block above).
if [ "$AGENT_POD" != "true" ]; then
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
    .fzf.zsh
    .fzf.bash
    .tool-versions
  )

  for file in "${files[@]}"; do
    link_entry "$DOTFILES_DIR/$file" "$HOME/$file" "$file"
  done

  # --- Symlink .config subdirectories ---
  echo ""
  echo "Creating .config symlinks..."

  config_dirs=(btop gh ghostty nvim rex yazi zellij)

  # The Polar Hyprland desktop only exists on Arch desktops; macOS,
  # devcontainers, agent pods and headless hosts get none of its configs or
  # scripts. Same guards as the GTK theming block above.
  if [ -f /etc/arch-release ] &&
    [ "${DEVCONTAINER:-}" != "true" ] &&
    [ "$AGENT_POD" != "true" ] &&
    [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    polar_desktop=true
    config_dirs+=(hypr noctalia fuzzel polar)
  else
    polar_desktop=false
  fi

  for dir in "${config_dirs[@]}"; do
    link_entry "$DOTFILES_DIR/.config/$dir" "$HOME/.config/$dir" ".config/$dir"
  done

  # dots-update is a host command, not a desktop one, so headless hosts get it
  # too. The devcontainer is skipped: its packages belong to the image, and it
  # has no user session to schedule the check.
  if [ "${DEVCONTAINER:-}" != "true" ]; then
    link_entry "$DOTFILES_DIR/bin/dots-update" "$LOCAL_BIN/dots-update" "~/.local/bin/dots-update"
    # repo-protect sets a repo's merge rules; the human runs it with his own
    # forge credentials, so it belongs on the host like dots-update.
    link_entry "$DOTFILES_DIR/bin/repo-protect" "$LOCAL_BIN/repo-protect" "~/.local/bin/repo-protect"
  fi

  # Polar desktop scripts. The glob picks up new scripts without touching this
  # list; Hyprland's config puts ~/.local/bin on PATH so binds call them bare.
  if [ "$polar_desktop" = true ]; then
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
      # community sources; config.toml lists the same set as enabled.
      echo ""
      echo "Enabling Noctalia plugins..."
      for plugin in \
        noctalia/bitwarden noctalia/notes noctalia/world_clock \
        noctalia/screen_recorder noctalia/wallpaper_depth \
        k4n4t4/hypr-submap 83raiders/scroll-indicator gcap0n1/f1 \
        jrohland/claudecode omertahaoztop/neuralwatt \
        yuuto/arch-updater mahmoudomiesh/network-monitor 3ri4ng0ld/ip-monitor \
        yahya637/process-monitor alexander/screen-toolkit \
        soulmanyes/workspace-restore nirusaki/clearclock \
        darulqutni-q/github-contributions-desktop; do
        noctalia msg plugins enable "$plugin" >/dev/null 2>&1 ||
          echo "  WARNING: could not enable ${plugin}; run inside the session: noctalia msg plugins enable ${plugin}"
      done
    else
      echo "  Skipping Noctalia setup (package not installed yet)"
    fi

    # Without this drop-in, a zellij session open in Ghostty stalls every
    # shutdown for 90 s; sighup.conf explains why.
    link_entry "$DOTFILES_DIR/.config/systemd/user/app-ghostty-surface-transient-.scope.d" \
      "$HOME/.config/systemd/user/app-ghostty-surface-transient-.scope.d" \
      ".config/systemd/user/app-ghostty-surface-transient-.scope.d"
    systemctl --user daemon-reload

    # Hyprland plugins. A plugin is C++ linked against the exact running
    # compositor, so this step builds rather than installs: hyprpm reads the
    # version from the live session, and `update` refreshes the headers and
    # rebuilds every added repository. The plugins themselves load at login from
    # plugins.lua, so a re-run here is what keeps them valid after a Hyprland
    # upgrade. Failures must not abort the install: a plugin that does not build
    # for this Hyprland version leaves the desktop working without it.
    if command -v hyprpm >/dev/null 2>&1; then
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

          # `add` refuses to build against stale headers, so `update` runs first.
          # It refreshes the headers after a Hyprland upgrade, rebuilds every
          # added repository and loads the enabled plugins.
          hyprpm update ||
            echo "  WARNING: a plugin failed to rebuild for this Hyprland version"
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
      systemctl --user enable hyprpolkitagent.service
      # The unit is ConditionEnvironment=WAYLAND_DISPLAY, so a first run from a
      # non-Wayland shell cannot start it. Enabling is what matters; a failure to
      # start must not abort the install under `set -e`.
      systemctl --user start hyprpolkitagent.service ||
        echo "  WARNING: polkit agent did not start; it will start at next login"
      echo "  Enabled hyprpolkitagent"
    else
      echo "  WARNING: systemctl not found; enable the polkit agent manually with:"
      echo "    systemctl --user enable --now hyprpolkitagent.service"
    fi

    # Nord on the Linux console, so ly and plain TTYs match the desktop. System
    # files, hence sudo; the unit's own comment explains why it is not a kernel
    # parameter. ly also gets its own copy in startup.sh, because its VT can come
    # up before the boot-time unit has a text console to paint.
    if command -v systemctl >/dev/null 2>&1 && command -v setvtrgb >/dev/null 2>&1; then
      sudo install -Dm644 "$DOTFILES_DIR/system/etc/vtrgb" /etc/vtrgb
      sudo install -Dm644 "$DOTFILES_DIR/system/etc/systemd/system/polar-console-palette.service" \
        /etc/systemd/system/polar-console-palette.service
      if [ -d /etc/ly ]; then
        sudo install -Dm755 "$DOTFILES_DIR/system/etc/ly/startup.sh" /etc/ly/startup.sh
      fi
      sudo systemctl daemon-reload
      # reenable, not enable: the unit moved from sysinit.target to
      # multi-user.target, and enable alone would leave the old .wants link.
      sudo systemctl reenable polar-console-palette.service
      sudo systemctl start polar-console-palette.service
      echo "  Applied the Nord console palette"
    fi

    # --- Nord Plymouth boot splash ---
    # The splash is baked into the signed UKI: the theme, the plymouth hook and
    # the cmdline drop-ins are read at mkinitcpio time, and a fresh UKI carries
    # no sbctl signature. Rebuild and re-sign run together, and a failed
    # verification aborts the install before the next boot instead of leaving a
    # UKI that Secure Boot refuses.
    if ! command -v plymouth-set-default-theme >/dev/null 2>&1; then
      echo "  Skipping the Polar boot splash (plymouth not installed)"
    elif ! command -v sbctl >/dev/null 2>&1; then
      echo "  Skipping the Polar boot splash (sbctl not installed, the UKI could not be re-signed)"
    else
      echo ""
      echo "Installing the Polar boot splash..."
      splash_src="$DOTFILES_DIR/system/usr/share/plymouth/themes/polar"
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

      # Keep the pre-splash UKIs once, so a theme that breaks early boot can be
      # rolled back from a rescue shell with a signed image that is known good.
      # `-n` means a re-run never replaces the first backup.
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

  # --- Link captain-miao config ---
  # config.toml is symlinked on the laptop so `pooled` stays unset (direct-local,
  # the default). Dev containers bake a *copy* with `pooled = true` instead,
  # mirroring the omp config.yml bake: pooling is a per-host role, and it has to
  # live in config.toml itself. dashboard-overrides.json is the dashboard's own
  # runtime store (pin/follow-up/default_agent/…) and gets rewritten by the
  # dashboard on every save — it has no `pooled` key, so a setting written there
  # is both never read and promptly clobbered.
  captain_miao_src="$DOTFILES_DIR/.config/captain-miao"
  captain_miao_dst="$HOME/.config/captain-miao"
  if [ ! -d "$captain_miao_src" ]; then
    echo "  Skipping .config/captain-miao (source not found: $captain_miao_src)"
  elif [ "${DEVCONTAINER:-}" = "true" ]; then
    echo ""
    echo "Baking captain-miao config with pooled mode..."
    # The destination may be a directory symlink left by an earlier install
    # (or the laptop path); it must become a real directory, not a link through
    # which the baked file would land back in ~/dotfiles.
    if [ -L "$captain_miao_dst" ]; then
      rm -f "$captain_miao_dst"
    fi
    mkdir -p "$captain_miao_dst"
    # Back up a real (non-symlink) existing file, matching link_entry.
    if [ -e "$captain_miao_dst/config.toml" ] && [ ! -L "$captain_miao_dst/config.toml" ]; then
      mv "$captain_miao_dst/config.toml" "$captain_miao_dst/config.toml.bak"
    fi
    if awk -f - "$captain_miao_src/config.toml" >"$captain_miao_dst/config.toml" <<'AWK'; then
/^[[:space:]]*\[/ && $0 !~ /^[[:space:]]*\[launcher\]/ { in_launcher = 0 }
/^[[:space:]]*\[launcher\]/ { print; print "pooled = true"; in_launcher = 1; next }
in_launcher && /^[[:space:]]*pooled[[:space:]]*=/ { next }
{ print }
AWK
      echo "  Wrote $captain_miao_dst/config.toml with pooled = true"
    else
      echo "  WARNING: bake failed, falling back to a plain symlink (pooled stays off)"
      rm -f "$captain_miao_dst/config.toml"
      link_entry "$captain_miao_src" "$captain_miao_dst" ".config/captain-miao"
    fi
  else
    link_entry "$captain_miao_src" "$captain_miao_dst" ".config/captain-miao"
  fi
fi # AGENT_POD guard: dotfile, .config and captain-miao symlinks

# --- Install Homebrew packages (macOS) ---
# A failure must not abort the install: the host keeps its current packages.
# The prefix is admin-owned, so dots-brew runs brew as its owner when needed.
if [ "$UNAME_OS" = "darwin" ] && [ "$AGENT_POD" != "true" ] && [ "${DEVCONTAINER:-}" != "true" ]; then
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
if [ "$UNAME_OS" = "darwin" ] && [ "$AGENT_POD" != "true" ] && [ "${DEVCONTAINER:-}" != "true" ] &&
  [ -d /Applications/Rex.app ]; then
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
if [ "$AGENT_POD" != "true" ] && [ "${DEVCONTAINER:-}" != "true" ]; then
  if [ -f /etc/arch-release ]; then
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
    if systemctl --user daemon-reload; then
      systemctl --user enable --now dots-update-check.timer ||
        echo "  WARNING: could not start the update check timer; run: systemctl --user enable --now dots-update-check.timer"
    else
      echo "  WARNING: systemctl --user is unavailable; enable the update check timer from a desktop session:"
      echo "    systemctl --user enable --now dots-update-check.timer"
    fi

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
    if systemctl --user daemon-reload; then
      systemctl --user enable --now claude-login-refresh.timer ||
        echo "  WARNING: could not start the login refresh timer; run: systemctl --user enable --now claude-login-refresh.timer"
    else
      echo "  WARNING: systemctl --user is unavailable; enable the login refresh timer from a desktop session:"
      echo "    systemctl --user enable --now claude-login-refresh.timer"
    fi
  elif [ "$UNAME_OS" = "darwin" ]; then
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

# --- Erlang + Elixir via asdf (Arch only) ---
# Versions come from ~/.tool-versions (linked above). asdf-vm is in aur.txt;
# the Erlang build deps (base-devel, ncurses, openssl) are in arch.txt.
# Erlang compiles from source (several minutes); the install skips an
# existing version, so re-runs are fast.
if [ -f /etc/arch-release ] && [ "$AGENT_POD" != "true" ] && command -v asdf >/dev/null 2>&1; then
  echo ""
  echo "Installing Erlang + Elixir via asdf..."
  for plugin in erlang elixir; do
    asdf plugin list 2>/dev/null | grep -qx "$plugin" || asdf plugin add "$plugin"
  done
  # wx (observer GUI), ODBC and Java bindings need extra system libs; skip them.
  # Erlang must install first: the Elixir build is tied to its OTP release.
  (cd "$HOME" &&
    KERL_CONFIGURE_OPTIONS="--without-wx --without-odbc --without-javac" asdf install erlang &&
    asdf install elixir)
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
if [ "$AGENT_POD" = "true" ] && [ -f "$DOTFILES_DIR/.omp/config-agent-pod.yml" ]; then
  CONFIG_OVERLAY="$DOTFILES_DIR/.omp/config-agent-pod.yml"
elif [ "$AGENT_POD" != "true" ] && [ "${DEVCONTAINER:-}" = "true" ] && [ -f "$DOTFILES_DIR/.omp/config-devcontainer.yml" ]; then
  CONFIG_OVERLAY="$DOTFILES_DIR/.omp/config-devcontainer.yml"
fi

# The lean agent-pod profile links only the authored config the pod runs on:
# WATCHDOG.md, config-devcontainer.yml and skills/ belong to the laptop and
# devcontainer installs; the pod's skills/ is narrowed to the agent-workflow skills
# linked after the loop. mcp.json is linked in both modes: the codebase-memory
# server is how the pod's agent learns the ticket's repo, and the other two are
# hosted (context7, gh_grep).
if [ "$AGENT_POD" = "true" ]; then
  omp_entries=(config.yml mcp.json AGENTS.md PERSONALITY.md agents extensions rules themes)
else
  omp_entries=(config.yml config-devcontainer.yml mcp.json AGENTS.md PERSONALITY.md WATCHDOG.md agents extensions rules skills themes)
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
if [ "$AGENT_POD" = "true" ]; then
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
# A PI_CONFIG_FILES env var could select an overlay dynamically for shells that
# source it - but two of the modes that need one never run a shell at all: the
# devcontainer's captain-miao remote/pooled session spawn (miao-server launches
# the agent binary directly with a hardcoded minimal env) and the agent pod's
# kelos_entrypoint.sh (a single `omp -p` process). So neither can rely on an env
# var, and the pod's image deliberately ships no overlay of its own. Deep-merge
# the overlay into config.yml itself at install time instead, so the file omp
# loads by default already has it - no env var required. Arrays replace wholesale
# (documented in the overlays' own headers), matching PI_CONFIG_FILES's merge
# semantics exactly (verified: both routes resolve tools.approvalMode to "yolo"
# identically). Falls back to a plain symlink of the base config.yml if
# python3/pip/pyyaml is unavailable - that fails safe (restrictive approvalMode)
# rather than silently leaving no config.yml at all.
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
if [ "$AGENT_POD" = "true" ]; then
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

# --- Install or update omp (Linux) ---
# The binary install.sh manages lives at $OMP_REAL, outside ~/.local/bin: on
# Linux hosts and devcontainers ~/.local/bin/omp is the sandbox wrapper symlink,
# so the two roles need separate paths. An older install kept the binary at
# ~/.local/bin/omp, so a real file there is migrated once. A host whose omp
# comes from an image or the OS keeps that binary untouched. `omp update`
# patches $OMP_REAL in place, so a re-run keeps it current instead of leaving
# it at the version that first ran. The update is best effort: a failure warns
# and the rest of the install
# continues, because the binary that is already there still works.
if [ "$UNAME_OS" = "linux" ]; then
  if [ -x "$OMP_REAL" ]; then
    echo ""
    echo "Updating omp..."
    # The updater targets the first `omp` on PATH. On a re-run ~/.local/bin/omp
    # is the sandbox wrapper symlink, whose target is a shebang script, and the
    # updater refuses to replace it. Put the real binary's directory first.
    PATH="$(dirname "$OMP_REAL"):$PATH" "$OMP_REAL" update ||
      echo "  WARNING: omp update failed; run it again once the network is reachable"
  elif [ -f "$LOCAL_BIN/omp" ] && [ ! -L "$LOCAL_BIN/omp" ]; then
    echo ""
    echo "Migrating ~/.local/bin/omp to $OMP_REAL..."
    mkdir -p "$(dirname "$OMP_REAL")"
    mv "$LOCAL_BIN/omp" "$OMP_REAL"
    chmod +x "$OMP_REAL"
    PATH="$(dirname "$OMP_REAL"):$PATH" "$OMP_REAL" update ||
      echo "  WARNING: omp update failed; run it again once the network is reachable"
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

if { [ "$UNAME_OS" = "linux" ] || [ "$UNAME_OS" = "darwin" ]; } && [ "$AGENT_POD" != "true" ]; then
  if [ "$UNAME_OS" = "darwin" ] && [ ! -x "$OMP_REAL" ] &&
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
  if [ "$UNAME_OS" = "darwin" ]; then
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
  if [ -L "$LOCAL_BIN/ompweb-sandbox" ] && [ "$(readlink -f "$LOCAL_BIN/ompweb-sandbox" 2>/dev/null)" = "$DOTFILES_DIR/bin/ompweb-sandbox" ]; then
    rm -f "$LOCAL_BIN/ompweb-sandbox"
    echo "  Removed ~/.local/bin/ompweb-sandbox (sandbox wrapper is not used here)"
  fi
fi

# --- Agent forge identities (plain Linux and macOS hosts) ---
# The sandbox reads the agents' GitHub and Forgejo credentials from
# ~/.config/omp-agent. Only a person can create the accounts and tokens, so the
# wizard runs only when a terminal is attached; the scheduled update check runs
# install.sh without one and only prints the hint.
if { [ "$UNAME_OS" = "linux" ] || [ "$UNAME_OS" = "darwin" ]; } && [ "$AGENT_POD" != "true" ] && [ "${DEVCONTAINER:-}" != "true" ]; then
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

# --- Install or update omp plugins ---
# omp npm plugins installed into ~/.omp/plugins/. omp's plugin state is runtime-
# managed (package.json + omp-plugins.lock.json), so we run the installer rather than
# committing a manifest. `omp update --plugins` is not the update path here: it only
# upgrades marketplace plugins (name@marketplace), and both specs below are an npm
# name and a git URL. A plain `omp install` of an installed plugin is refused, so
# --force re-resolves the spec — the latest npm release for cc-safety-net, the
# branch head for the fork — and reinstalls it when it moved.
# cc-safety-net: PreToolUse hook blocking destructive commands (rm -rf, git reset --hard,
# git push --force, etc.) and secret-file reads (~/.ssh/*, .env, ~/.aws, …). Strict
# preset: set CC_SAFETY_NET_LEVEL=strict in the environment (e.g. .zshenv) — check the
# cc-safety-net docs for the canonical pinning method before adding it.
# neuralwatt: our fork (TomGrozev/fork-pi-neuralwatt) of @aliou/pi-neuralwatt — the
# feat/omp-support branch carries the omp adaptations (sub-bar status line, host
# compat). Pin branch + URL so a fresh install lands on the fork, not the published
# @mikefreno/omp-neuralwatt port, which lags upstream.
OMP_PLUGINS=(cc-safety-net "https://github.com/TomGrozev/fork-pi-neuralwatt#feat/omp-support")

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

if [ -n "$OMP_BIN" ]; then
  for plugin in "${OMP_PLUGINS[@]}"; do
    echo ""
    echo "Installing or updating $plugin plugin for omp..."
    "$OMP_BIN" install --force "$plugin"
  done
fi

# --- Download Zellij WASM plugins ---
# Skipped in AGENT_POD mode: the pod runs `omp -p`, a single headless process
# with no terminal, so it never starts zellij. The base image ships the zellij
# binary but not these plugin WASMs, and they only ever land in
# ~/.config/zellij — which the pod does not link either.
if [ "$AGENT_POD" != "true" ]; then
  echo ""
  echo "Downloading Zellij plugins..."

  ZELLIJ_PLUGIN_DIR="$HOME/.config/zellij/plugins"
  mkdir -p "$ZELLIJ_PLUGIN_DIR"

  # Plugin WASM assets keep the same filename across releases, so the installed
  # copy carries no version — stamp the resolved release tag next to each file
  # at download time (.<name>.tag) and compare against the latest release on
  # later runs, mirroring the miao/r3 update checks above.
  ZELLIJ_PLUGIN_NAMES=("zjstatus.wasm" "zellij-autolock.wasm" "zellij_forgot.wasm")
  ZELLIJ_PLUGIN_URLS=(
    "https://github.com/dj95/zjstatus/releases/latest/download/zjstatus.wasm"
    "https://github.com/fresh2dev/zellij-autolock/releases/latest/download/zellij-autolock.wasm"
    "https://github.com/karimould/zellij-forgot/releases/latest/download/zellij_forgot.wasm"
  )

  for i in "${!ZELLIJ_PLUGIN_NAMES[@]}"; do
    plugin_name="${ZELLIJ_PLUGIN_NAMES[$i]}"
    plugin_path="$ZELLIJ_PLUGIN_DIR/$plugin_name"
    plugin_stamp="$ZELLIJ_PLUGIN_DIR/.$plugin_name.tag"
    # ${url%/releases/*} → https://github.com/<owner>/<repo>
    plugin_repo="${ZELLIJ_PLUGIN_URLS[$i]%/releases/*}"

    # The latest-download URL 302s to releases/download/<tag>/... — the resolved
    # tag drives the up-to-date check. Fall back to the GitHub API if the
    # redirect probe fails.
    plugin_tag="$(curl -fsSI -o /dev/null -w '%{redirect_url}' "${ZELLIJ_PLUGIN_URLS[$i]}" 2>/dev/null |
      sed -nE 's#.*/releases/download/([^/]+)/.*#\1#p')"
    if [ -z "$plugin_tag" ] && command -v jq >/dev/null 2>&1; then
      plugin_tag="$(curl -fsSL "https://api.github.com/repos/${plugin_repo#https://github.com/}/releases/latest" |
        jq -r '.tag_name // empty' 2>/dev/null)"
    fi

    if [ -f "$plugin_path" ] && [ -f "$plugin_stamp" ] && [ -n "$plugin_tag" ] &&
      [ "$(cat "$plugin_stamp" 2>/dev/null)" = "$plugin_tag" ]; then
      echo "  $plugin_name already up to date ($plugin_tag), skipping"
      continue
    fi

    if [ -f "$plugin_path" ] && [ -n "$plugin_tag" ]; then
      echo "  $plugin_name installed, latest is $plugin_tag — updating..."
    else
      echo "  Downloading $plugin_name..."
    fi

    # Download to a temp file and only replace on success, so a failed update
    # never leaves a truncated/trashed plugin behind.
    tmp_plugin="$(mktemp "${plugin_path}.XXXXXX")"
    if curl -fsSL --progress-bar -o "$tmp_plugin" "${ZELLIJ_PLUGIN_URLS[$i]}"; then
      mv "$tmp_plugin" "$plugin_path"
      chmod 644 "$plugin_path"
      printf '%s\n' "$plugin_tag" >"$plugin_stamp"
    else
      echo "    Warning: Failed to download $plugin_name"
      rm -f "$tmp_plugin"
    fi
  done
fi # AGENT_POD guard: Zellij WASM plugins

# --- Install codebase-memory-mcp ---
# Runs in every mode, AGENT_POD included: the pod's image ships neither the
# binary nor an index, and the pod's mcp.json names it. The presence check below
# is what makes that safe — the laptop and the devcontainer already have it, so
# this is a no-op there.
echo ""
echo "Installing codebase-memory-mcp..."

CODEBASE_MEMORY_MCP_BIN="$LOCAL_BIN/codebase-memory-mcp"

if [ -x "$CODEBASE_MEMORY_MCP_BIN" ]; then
  echo "  codebase-memory-mcp already installed, skipping"
else
  # Map host platform → upstream archive naming.
  case "$UNAME_OS" in
  darwin) OS_PART="darwin" ;;
  linux) OS_PART="linux" ;;
  *)
    echo "    Error: unsupported OS '$UNAME_OS' (only darwin and linux are supported)" >&2
    exit 1
    ;;
  esac

  case "$UNAME_ARCH" in
  arm64 | aarch64) ARCH_PART="arm64" ;;
  x86_64 | amd64) ARCH_PART="amd64" ;;
  *)
    echo "    Error: unsupported architecture '$UNAME_ARCH'" >&2
    exit 1
    ;;
  esac

  # Upstream naming convention: Linux uses the -portable archive variant.
  if [ "$OS_PART" = "linux" ]; then
    ARCHIVE_NAME="codebase-memory-mcp-${OS_PART}-${ARCH_PART}-portable.tar.gz"
  else
    ARCHIVE_NAME="codebase-memory-mcp-${OS_PART}-${ARCH_PART}.tar.gz"
  fi

  RELEASE_BASE="https://github.com/DeusData/codebase-memory-mcp/releases/latest/download"
  ARCHIVE_URL="$RELEASE_BASE/$ARCHIVE_NAME"
  CHECKSUMS_URL="$RELEASE_BASE/checksums.txt"

  # Subshell-local temp dir + EXIT trap: nothing leaks on failure under set -e,
  # and the trap stays scoped to this block instead of lingering script-wide.
  (
    set -e
    TMPDIR="$(mktemp -d)"
    trap 'rm -rf "$TMPDIR"' EXIT
    ARCHIVE_PATH="$TMPDIR/$ARCHIVE_NAME"
    CHECKSUMS_PATH="$TMPDIR/checksums.txt"

    curl -fL --progress-bar -o "$ARCHIVE_PATH" "$ARCHIVE_URL"
    curl -fL --progress-bar -o "$CHECKSUMS_PATH" "$CHECKSUMS_URL"

    # Verify SHA-256 checksum
    if command -v sha256sum >/dev/null 2>&1; then
      ACTUAL_SHA="$(sha256sum "$ARCHIVE_PATH" | awk '{print $1}')"
    elif command -v shasum >/dev/null 2>&1; then
      ACTUAL_SHA="$(shasum -a 256 "$ARCHIVE_PATH" | awk '{print $1}')"
    else
      echo "    Error: neither sha256sum nor shasum found; cannot verify checksum" >&2
      exit 1
    fi

    EXPECTED_SHA="$(awk -v f="$ARCHIVE_NAME" '$2==f {print $1}' "$CHECKSUMS_PATH")"
    if [ -z "$EXPECTED_SHA" ]; then
      echo "    Error: no checksum entry for $ARCHIVE_NAME in checksums.txt" >&2
      exit 1
    fi

    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
      echo "    Error: SHA-256 mismatch for $ARCHIVE_NAME" >&2
      echo "      expected: $EXPECTED_SHA" >&2
      echo "      actual:   $ACTUAL_SHA" >&2
      exit 1
    fi

    tar -xzf "$ARCHIVE_PATH" -C "$TMPDIR"
    if [ ! -f "$TMPDIR/codebase-memory-mcp" ]; then
      echo "    Error: archive did not contain a 'codebase-memory-mcp' binary" >&2
      exit 1
    fi
    mv "$TMPDIR/codebase-memory-mcp" "$CODEBASE_MEMORY_MCP_BIN"
    chmod +x "$CODEBASE_MEMORY_MCP_BIN"
  )

  echo "  codebase-memory-mcp installed to ~/.local/bin/codebase-memory-mcp"
fi

# --- Install flate (Flux GitOps renderer) ---
# Arch hosts only, like the arch.txt packages above: a macOS host gets flate from
# Homebrew if it ever needs it. Skipped in AGENT_POD mode: an agent pod holds no
# Flux repositories, so flate has nothing to render.
if [ -f /etc/arch-release ] && [ "$AGENT_POD" != "true" ]; then
  echo ""
  echo "Installing flate..."

  FLATE_BIN="$LOCAL_BIN/flate"

  if [ -x "$FLATE_BIN" ]; then
    echo "  flate already installed, skipping"
  else
    # Upstream publishes no Arch or AUR package, so the release archive is the
    # only install source. The guard above limits this block to Arch, so the
    # linux asset is the only one needed.
    OS_PART="linux"

    case "$UNAME_ARCH" in
    arm64 | aarch64) ARCH_PART="arm64" ;;
    x86_64 | amd64) ARCH_PART="amd64" ;;
    *)
      echo "    Error: unsupported architecture '$UNAME_ARCH'" >&2
      exit 1
      ;;
    esac

    # The asset name embeds the release version with its leading "v" removed
    # (flate_0.6.5_linux_amd64.tar.gz), so /latest/download/ cannot build this
    # URL. Resolve the tag from the GitHub API and derive the asset name.
    echo "  Resolving latest flate release..."
    # sed reads the whole body: an early-exiting reader (grep -m1) closes the
    # pipe and makes curl report a write failure on stderr.
    FLATE_TAG="$(curl -fsSL https://api.github.com/repos/home-operations/flate/releases/latest |
      sed -nE 's/.*"tag_name":[[:space:]]*"([^"]+)".*/\1/p')"
    if [ -z "$FLATE_TAG" ]; then
      echo "    Error: could not resolve latest flate release tag" >&2
      exit 1
    fi

    ARCHIVE_NAME="flate_${FLATE_TAG#v}_${OS_PART}_${ARCH_PART}.tar.gz"
    RELEASE_BASE="https://github.com/home-operations/flate/releases/download/${FLATE_TAG}"
    ARCHIVE_URL="$RELEASE_BASE/$ARCHIVE_NAME"
    # Upstream publishes one digest file beside each archive. It holds the hex
    # hash alone, with no file name field to match against.
    CHECKSUM_URL="$ARCHIVE_URL.sha256"

    # Subshell-local temp dir + EXIT trap: nothing leaks on failure under set -e,
    # and the trap stays scoped to this block instead of lingering script-wide.
    (
      set -e
      TMPDIR="$(mktemp -d)"
      trap 'rm -rf "$TMPDIR"' EXIT
      ARCHIVE_PATH="$TMPDIR/$ARCHIVE_NAME"
      CHECKSUM_PATH="$TMPDIR/$ARCHIVE_NAME.sha256"

      echo "  Downloading flate ${FLATE_TAG}..."
      curl -fL --progress-bar -o "$ARCHIVE_PATH" "$ARCHIVE_URL"
      curl -fL --progress-bar -o "$CHECKSUM_PATH" "$CHECKSUM_URL"

      if command -v sha256sum >/dev/null 2>&1; then
        ACTUAL_SHA="$(sha256sum "$ARCHIVE_PATH" | awk '{print $1}')"
      elif command -v shasum >/dev/null 2>&1; then
        ACTUAL_SHA="$(shasum -a 256 "$ARCHIVE_PATH" | awk '{print $1}')"
      else
        echo "    Error: neither sha256sum nor shasum found; cannot verify checksum" >&2
        exit 1
      fi

      EXPECTED_SHA="$(tr -d '[:space:]' <"$CHECKSUM_PATH")"
      if [ -z "$EXPECTED_SHA" ]; then
        echo "    Error: checksum file for $ARCHIVE_NAME is empty" >&2
        exit 1
      fi

      if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
        echo "    Error: SHA-256 mismatch for $ARCHIVE_NAME" >&2
        echo "      expected: $EXPECTED_SHA" >&2
        echo "      actual:   $ACTUAL_SHA" >&2
        exit 1
      fi

      tar -xzf "$ARCHIVE_PATH" -C "$TMPDIR"
      if [ ! -f "$TMPDIR/flate" ]; then
        echo "    Error: archive did not contain a 'flate' binary" >&2
        exit 1
      fi
      mv "$TMPDIR/flate" "$FLATE_BIN"
      chmod +x "$FLATE_BIN"
    )

    echo "  flate installed to ~/.local/bin/flate"
  fi
fi # AGENT_POD guard: flate

# --- Install captain-miao (coding agent session manager) ---
# Skipped in AGENT_POD mode, together with the up-to-date check and the
# install/update block below: the pod's image ships both binaries, and an
# unattended run never launches the dashboard.
if [ "$AGENT_POD" != "true" ]; then
  # Installs the `miao` dashboard binary. The `miao-server` daemon is a separate
  # release asset and ships in the devcontainer image. Release assets embed the
  # version in their filename (miao-bundled-all-server-v0.6.0-<triple>.tar.gz),
  # so the tag is resolved from the GitHub API rather than /latest/download/.
  # Upstream ships no checksums file, so this block does not verify a digest.
  echo ""
  echo "Installing captain-miao..."

  MIAO_BIN="$LOCAL_BIN/miao"

  # Resolve the latest release tag first — it drives both the up-to-date check
  # below and the download URL.
  echo "  Resolving latest captain-miao release..."
  MIAO_TAG="$(curl -fsSL https://api.github.com/repos/hyperlogue/captain-miao/releases/latest |
    grep -m1 '"tag_name"' | sed -E 's/.*"([^"]+)".*/\1/')"
  if [ -z "$MIAO_TAG" ]; then
    echo "    Error: could not resolve latest captain-miao release tag" >&2
    exit 1
  fi

  # --- Up-to-date check ---
  # `miao -V` prints the bare SemVer (no leading "v", e.g. "0.8.0"), while the
  # GitHub tag carries a "v" prefix (e.g. "v0.8.0") — strip it before comparing.
  # The -V output format varies with the clap version miao was built with: newer
  # builds print just "0.8.0", older ones print "miao 0.8.0", so we extract the
  # trailing SemVer rather than doing exact-string equality.
  # Query the binary we own in ~/.local/bin, else whatever is on PATH (e.g. the
  # devcontainer image's miao). Reinstall only when the installed version differs
  # from the latest release.
  if [ -x "$MIAO_BIN" ]; then
    MIAO_VERSION_CMD="$MIAO_BIN"
  elif command -v miao >/dev/null 2>&1; then
    MIAO_VERSION_CMD="$(command -v miao)"
  else
    MIAO_VERSION_CMD=""
  fi

  INSTALL_MIAO=0
  if [ -n "$MIAO_VERSION_CMD" ]; then
    INSTALLED_VERSION="$("$MIAO_VERSION_CMD" -V 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1)"
    LATEST_VERSION="${MIAO_TAG#v}"
    if [ -n "$INSTALLED_VERSION" ] && [ "$INSTALLED_VERSION" = "$LATEST_VERSION" ]; then
      echo "  captain-miao already up to date ($INSTALLED_VERSION), skipping"
    else
      if [ -n "$INSTALLED_VERSION" ]; then
        echo "  captain-miao $INSTALLED_VERSION installed, latest is $LATEST_VERSION — updating..."
      else
        echo "  No installed captain-miao version detected, installing $LATEST_VERSION..."
      fi
      INSTALL_MIAO=1
    fi
  else
    INSTALL_MIAO=1
  fi

  # --- Install / update ---
  if [ "$INSTALL_MIAO" = "1" ]; then
    # Detect OS → target-triple OS/vendor segment
    case "$UNAME_OS" in
    darwin) OS_PART="apple-darwin" ;;
    linux) OS_PART="unknown-linux-gnu" ;;
    *)
      echo "    Error: unsupported OS '$UNAME_OS' (only darwin and linux are supported)" >&2
      exit 1
      ;;
    esac

    case "$UNAME_ARCH" in
    arm64 | aarch64) ARCH_PART="aarch64" ;;
    x86_64 | amd64) ARCH_PART="x86_64" ;;
    *)
      echo "    Error: unsupported architecture '$UNAME_ARCH'" >&2
      exit 1
      ;;
    esac

    ARCHIVE_NAME="miao-bundled-all-server-${MIAO_TAG}-${ARCH_PART}-${OS_PART}.tar.gz"
    ARCHIVE_URL="https://github.com/hyperlogue/captain-miao/releases/download/${MIAO_TAG}/${ARCHIVE_NAME}"

    # Subshell-local temp dir + EXIT trap: nothing leaks on failure under set -e.
    (
      set -e
      TMPDIR="$(mktemp -d)"
      trap 'rm -rf "$TMPDIR"' EXIT
      ARCHIVE_PATH="$TMPDIR/$ARCHIVE_NAME"

      echo "  Downloading captain-miao ${MIAO_TAG}..."
      curl -fL --progress-bar -o "$ARCHIVE_PATH" "$ARCHIVE_URL"

      # Archive layout: miao-bundled-all-server-<tag>-<triple>/miao
      tar -xzf "$ARCHIVE_PATH" -C "$TMPDIR"
      EXTRACTED_BIN="$TMPDIR/miao-bundled-all-server-${MIAO_TAG}-${ARCH_PART}-${OS_PART}/miao"
      if [ ! -f "$EXTRACTED_BIN" ]; then
        echo "    Error: archive did not contain the miao binary at expected path" >&2
        exit 1
      fi
      mv "$EXTRACTED_BIN" "$MIAO_BIN"
      chmod +x "$MIAO_BIN"
    )

    echo "  captain-miao installed to ~/.local/bin/miao"
  fi
fi # AGENT_POD guard: captain-miao, its up-to-date check and install/update

# --- Clean up Plannotator (replaced by r3) ---
# Skipped in AGENT_POD mode, with the r3 blocks below: the pod runs none of
# these tools.
if [ "$AGENT_POD" != "true" ]; then
  if [ -f "$LOCAL_BIN/plannotator" ]; then
    echo ""
    echo "Removing old Plannotator (replaced by r3)..."
    rm -f "$LOCAL_BIN/plannotator"
    echo "  plannotator removed"
  fi

  # --- Install r3 (review tool) ---
  # r3 ships no CLI version flag, so the installed version is read from its npm
  # package.json and compared against the latest published version; reinstall
  # only when they differ.
  echo ""
  echo "Installing r3..."

  R3_INSTALLED_VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' \
    "$HOME/.local/lib/node_modules/@hyperlogue/r3/package.json" 2>/dev/null |
    head -n1 | sed -E 's/.*"([^"]+)".*/\1/')"
  R3_LATEST_VERSION="$(npm view @hyperlogue/r3 version 2>/dev/null)"

  if [ -z "$R3_LATEST_VERSION" ]; then
    echo "  Could not resolve latest r3 version; leaving installed version as-is"
  elif [ -n "$R3_INSTALLED_VERSION" ] && [ "$R3_INSTALLED_VERSION" = "$R3_LATEST_VERSION" ]; then
    echo "  r3 already up to date ($R3_INSTALLED_VERSION), skipping"
  else
    if [ -n "$R3_INSTALLED_VERSION" ]; then
      echo "  r3 $R3_INSTALLED_VERSION installed, latest is $R3_LATEST_VERSION — updating..."
    else
      echo "  No installed r3 version detected, installing $R3_LATEST_VERSION..."
    fi
    npm install -g --prefix "$HOME/.local" @hyperlogue/r3
    echo "  r3 installed (${R3_LATEST_VERSION}) to ~/.local/bin/r3"
  fi

  # --- Point r3 at the shared review server ---
  # One r3 server serves every machine, so this config makes the CLI a client
  # of r3.theg.house rather than a per-workspace server. R3_URL is r3's own
  # backend override, resolved as R3_URL > nearest .r3.json backendUrl > user
  # backendUrl > a local server. A shell that exports R3_URL therefore needs no
  # config; backendUrl is set for the tools that do not inherit the variable.
  # The call edits local config even while R3_URL is set, so it needs no network.
  R3_BACKEND_URL="${R3_URL:-https://r3.theg.house}"
  if r3 config set backendUrl "$R3_BACKEND_URL" >/dev/null 2>&1; then
    echo "  r3 backend: $R3_BACKEND_URL"
  else
    echo "  WARNING: could not set r3 backendUrl to $R3_BACKEND_URL"
    echo "  (run: r3 config set backendUrl $R3_BACKEND_URL)"
  fi

fi # AGENT_POD guard: Plannotator cleanup, r3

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
if [ "$AGENT_POD" = "true" ]; then
  MATT_POCOCK_SKILLS=(tdd code-review pr domain-modeling)
fi

# --- Link the diagram-design profile ---
# A profile is a full style guide kept outside the skill install, so an update of
# the skill cannot erase it. The install step below copies it into the installed
# working copy; that copy is what suppresses the skill's first-run style question.
# Only nord.md is linked, so profiles saved for other clients stay off this repo.
link_entry "$DOTFILES_DIR/.diagram-design/profiles/nord.md" \
  "$HOME/.diagram-design/profiles/nord.md" ".diagram-design/profiles/nord.md"

if command -v npm &>/dev/null; then
  echo ""
  echo "Installing skills..."
  echo "  Remove all existing skills..."
  rm -rf "$HOME/.agents/skills/" || true

  echo "  Installing Matt Pocock engineering skills..."
  matt_pocock_skill_args=()
  for skill in "${MATT_POCOCK_SKILLS[@]}"; do
    matt_pocock_skill_args+=(-s "$skill")
  done
  npx skills add mattpocock/skills "${matt_pocock_skill_args[@]}" -a universal -y -g

  echo "  Removing bundled upstream implement, to-tickets and implement-spec (local variants shadow them)..."
  rm -rf "$HOME/.agents/skills/implement" "$HOME/.agents/skills/to-tickets" "$HOME/.agents/skills/implement-spec" || true
  if [ -d "$HOME/.agents/skills/implement" ] || [ -d "$HOME/.agents/skills/to-tickets" ] || [ -d "$HOME/.agents/skills/implement-spec" ]; then
    echo "  WARNING: failed to remove upstream implement/to-tickets/implement-spec; local variants may be shadowed"
  fi

  echo "  Installing conventional-commit skill..."
  npx skills add https://github.com/github/awesome-copilot --skill conventional-commit -a universal -y -g

  # Installed in AGENT_POD mode too: a pod handed a UI ticket should be able to
  # reach them. They stay invisible in the pod until the agent image's own
  # skills.includeSkills allowlist (TomGrozev/devcontainers,
  # images/agent/agent.yml) names them.
  echo "  Installing frontend-design skill..."
  npx skills add https://github.com/anthropics/skills --skill frontend-design -a universal -y -g

  echo "  Installing apple-design skill..."
  npx skills add https://github.com/emilkowalski/skills --skill apple-design -a universal -y -g

  # The local writing-prose skill runs the avoid-ai-writing-detector npm package
  # as its prose gate; `npx` fetches it at gate time, so no install is needed.

  # The r3 review loop runs on the laptop only, so its tools install with the
  # r3 executable above, not in the pod.
  if [ "$AGENT_POD" != "true" ]; then
    # Pre-PR security review of a diff (Apache-2.0), for interactive sessions only.
    echo "  Installing security-review skill..."
    npx skills add getsentry/skills --skill security-review -a universal -y -g
  fi

  # Diagram design (MIT) draws the diagram of an r3 review page. Installing the
  # skill writes a pristine references/style-guide.md, so the `nord` profile is
  # copied over it after every install. A leading profile header in that file
  # marks the guide as customized, which skips the first-run style question in
  # every repository without a `.diagram-design` marker (see the skill's
  # references/profiles.md, "Resolve without a valid marker").
  echo "  Installing diagram-design skill..."
  npx skills add cathrynlavery/diagram-design --skill diagram-design -a universal -y -g

  # `npx skills add` ships the skill's other scripts but not this one. The guide
  # runs it to check the diagram's geometry (label masks, connectors, ports), so fetch it from the repo's
  # default branch. It imports only the standard library, so it needs no sibling.
  diagram_scripts="$HOME/.agents/skills/diagram-design/scripts"
  if [ -d "$diagram_scripts" ]; then
    diagram_geometry="$diagram_scripts/verify-geometry.py"
    if curl -fsSL -o "$diagram_geometry.tmp" \
      "https://raw.githubusercontent.com/cathrynlavery/diagram-design/main/scripts/verify-geometry.py"; then
      mv "$diagram_geometry.tmp" "$diagram_geometry"
      echo "  Installed diagram-design geometry check"
    else
      rm -f "$diagram_geometry.tmp"
      echo "  WARNING: could not download the diagram-design geometry check"
    fi
  else
    echo "  WARNING: diagram-design scripts directory is missing"
  fi

  diagram_profile="$HOME/.diagram-design/profiles/nord.md"
  diagram_guide="$HOME/.agents/skills/diagram-design/references/style-guide.md"
  if [ -f "$diagram_profile" ] && [ -d "$(dirname "$diagram_guide")" ]; then
    cp "$diagram_profile" "$diagram_guide"
    echo "  Selected diagram-design profile nord"
  else
    echo "  WARNING: could not select the nord profile for diagram-design"
  fi
else
  echo "  npm not found. Install Node.js to install agent skills."
fi

# Rex's agent skill teaches omp the `rex` CLI (sessions, splits, `rex open`).
# omp counts as "pi" to Rex, and its skill lands in ~/.agents/skills, which the
# block above wipes, so this runs after it. Pi has no hooks, so only the skill
# is installed. Skipped where rex is absent (the Arch laptop) and in agent pods,
# whose includeSkills allowlist would hide it anyway.
if [ "$AGENT_POD" != "true" ] && command -v rex &>/dev/null; then
  echo "  Installing Rex skill..."
  rex skill setup --agent pi || echo "  WARNING: rex skill setup failed"
fi

echo ""
echo "✅ Done! Restart your shell or run: source ~/.zshrc"
