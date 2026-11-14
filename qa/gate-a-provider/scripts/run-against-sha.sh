#!/usr/bin/env bash
# Usage: qa/gate-a-provider/scripts/run-against-sha.sh <repo> <full-40-char-sha> <new-worktree-dir>
# Independently runs this QA (UNTRACKED overlay of qa/gate-a-provider) against an implementation SHA, in a NEW detached worktree.
# Runs: (1) the live-readiness regressions, (2) the whole independent QA suite, (3) the candidate's own offline provider suite.
# Safety: never deletes or overwrites; destination must not exist; offline only (the repo's socket guard is active); no credentials, no paid calls, no Paper.
# Exit code is non-zero if ANY of the three fail. The QA files are never edited.
set -euo pipefail
die() { echo "REFUSED: $*" >&2; exit 2; }
[ "$#" -eq 3 ] || die "usage: $0 <repo> <full-sha> <new-worktree-dir>"
cand_in="$1"; sha="$2"; dest_in="$3"
src="$(cd "$(dirname "$0")/.." && pwd -P)"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "SHA must be 40 hex characters"
cand="$(cd "$cand_in" && pwd -P)"
git -C "$cand" cat-file -e "$sha^{commit}" 2>/dev/null || die "commit $sha not in $cand (fetch it first)"
[ ! -e "$dest_in" ] && [ ! -L "$dest_in" ] || die "destination exists; never overwritten"
[ -d "$(dirname "$dest_in")" ] || die "destination parent missing"
dest="$(cd "$(dirname "$dest_in")" && pwd -P)/$(basename "$dest_in")"
case "$dest/" in "$cand"/*|"$src"/*) die "destination must be outside the candidate and the QA tree";; esac
find "$src" -type l | grep -q . && die "QA tree contains symlinks"
qa_repo="$(git -C "$src" rev-parse --show-toplevel)"
[ -z "$(git -C "$qa_repo" status --porcelain --untracked-files=all -- "$src")" ] || die "QA tree has uncommitted changes"
export QA_HARNESS_SHA="$(git -C "$qa_repo" rev-parse HEAD)"
git -C "$cand" worktree add --detach "$dest" "$sha" >/dev/null
[ "$(git -C "$dest" rev-parse HEAD)" = "$sha" ] || die "worktree not at $sha"
cd "$dest"
pnpm install --frozen-lockfile >/dev/null
rm -rf qa/gate-a-provider && mkdir -p qa && cp -R "$src" qa/gate-a-provider && rm -rf qa/gate-a-provider/evidence qa/gate-a-provider/scripts
echo "candidate=$sha harness=$QA_HARNESS_SHA node=$(node -v) platform=$(node -p 'process.platform+"/"+process.arch')"
rc=0
echo "=== 1/3 live-readiness regressions (all must pass; the controls must still pass)"
pnpm vitest run --config qa/gate-a-provider/vitest.config.ts qa/gate-a-provider/test/live-readiness-regressions.test.ts --reporter=verbose || rc=$?
echo "=== 2/3 whole independent QA suite"
pnpm vitest run --config qa/gate-a-provider/vitest.config.ts || rc=$?
echo "=== 3/3 candidate's own offline provider suite"
if [ -f experiments/gate-a-provider-readiness/vitest.config.ts ]; then pnpm vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts || rc=$?; else echo "(candidate has no experiments/gate-a-provider-readiness; skipped)"; fi
exit "$rc"
