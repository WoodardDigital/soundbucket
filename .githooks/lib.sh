# Shared by the SoundBucket git hooks. Sourced, not run.
GITLEAKS_VERSION=8.30.1
root=$(git rev-parse --show-toplevel)
# A checkout without .gitleaks.toml (an older branch) still gets gitleaks' built-in rules.
if [ -f "$root/.gitleaks.toml" ]; then
  cfg=(--config "$root/.gitleaks.toml")
else
  cfg=()
fi

need_gitleaks() {
  if ! command -v gitleaks >/dev/null 2>&1; then
    cat >&2 <<MSG
secret scan: gitleaks is not installed, so this was refused.
Install gitleaks $GITLEAKS_VERSION (pacman -S gitleaks, or the release binary
checked against gitleaks_${GITLEAKS_VERSION}_checksums.txt) and try again.
MSG
    exit 1
  fi
}
