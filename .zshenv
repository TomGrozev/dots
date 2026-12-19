# Keep each PATH entry once across .zshenv, .zprofile and .zshrc prepends.
typeset -U path

# uv
export PATH="$HOME/.local/bin:$PATH"

# ompweb spawns its own omp fork build; run it through the sandbox wrapper
# (needs PATH above for node/npx when the wrapper fetches a missing runner).
if [ -x "$HOME/.local/bin/ompweb-sandbox" ]; then
  export OMP_WEB_OMP_BIN="$HOME/.local/bin/ompweb-sandbox"
fi
