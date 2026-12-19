# Keep each PATH entry once across .zshenv, .zprofile and .zshrc prepends.
typeset -U path

# uv
export PATH="$HOME/.local/bin:$PATH"
