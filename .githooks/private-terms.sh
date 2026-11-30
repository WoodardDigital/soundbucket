#!/usr/bin/env bash
# Private-terms guard: refuses text that names the maintainer's own hosts, buckets or
# other private details. The patterns are NOT in this repository (that would publish them):
# they come from $SB_PRIVATE_TERMS (newline-separated, CI secret) or from the file
# $SB_PRIVATE_TERMS_FILE (default: private/terms.txt, git-ignored). One extended regex per
# line, matched case-insensitively; blank lines and lines starting with # are ignored.
# Without patterns the guard does nothing (a contributor's checkout has none).
#
# Usage: private-terms.sh --staged      added lines of the staged diff (pre-commit)
#        private-terms.sh --tree        every tracked file (CI)
#        private-terms.sh --message F   a commit message file (commit-msg), or "-" for stdin
# Output names files and line numbers only, never the matching text or the pattern,
# because CI logs of a public repository are public.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
pat=$(mktemp)
trap 'rm -f "$pat"' EXIT
if [ -n "${SB_PRIVATE_TERMS:-}" ]; then
  printf '%s\n' "$SB_PRIVATE_TERMS" >"$pat"
else
  f=${SB_PRIVATE_TERMS_FILE:-$root/private/terms.txt}
  [ -f "$f" ] && cat "$f" >"$pat"
fi
sed -i -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$pat"
if [ ! -s "$pat" ]; then
  [ "${1:-}" = "--tree" ] && echo "private terms: no patterns configured, skipped" >&2
  exit 0
fi

fail=0
case "${1:-}" in
  --staged)
    # file:line for every added line that matches.
    hits=$(git diff --cached -U0 --no-color --diff-filter=ACMR | awk '
      /^\+\+\+ b\// { file = substr($0, 7); next }
      /^@@/ { split($3, a, ","); line = substr(a[1], 2) + 0; next }
      /^\+/ { print file ":" line ":" substr($0, 2); line++ }' | grep -Eif "$pat" | cut -d: -f1,2 || true)
    ;;
  --tree)
    hits=$(git -C "$root" grep -nIEi -f "$pat" -- . | cut -d: -f1,2 || true)
    ;;
  --message)
    src=${2:--}
    hits=$( (if [ "$src" = "-" ]; then cat; else cat "$src"; fi) | grep -v '^#' | grep -nEi -f "$pat" | cut -d: -f1 | sed 's/^/commit message line /' || true)
    ;;
  *) echo "usage: $0 --staged | --tree | --message FILE" >&2; exit 2 ;;
esac
if [ -n "$hits" ]; then
  echo "private terms: these lines name something private (text not shown):" >&2
  printf '  %s\n' $hits >&2
  fail=1
fi
exit $fail
