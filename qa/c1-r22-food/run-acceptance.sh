#!/usr/bin/env bash
# Round 22 food acceptance runner (QA only, offline). usage: bash run-acceptance.sh <candidate-sha> [qa-ref]
#   qa-ref defaults to windows-backup/qa/c1-r22-food-acceptance. Production files are never touched.
# 1) detached worktree of the candidate + QA overlay  2) verifies every historical test byte-for-byte against BYTE-MANIFEST.txt
# 3) runs: original R17 (23), R18 probes (21), R21 acceptance (33), R22 acceptance (23)
set -uo pipefail
SHA="${1:?candidate sha}"; QA_REF="${2:-windows-backup/qa/c1-r22-food-acceptance}"
here="$(git rev-parse --show-toplevel)"; T="$(mktemp -d "${TMPDIR:-/tmp}/c1-r22-XXXXXX")"
git -C "$here" worktree add --detach -q "$T/tree" "$SHA" || exit 2
cd "$T/tree" || exit 2
echo "candidate: $(git rev-parse HEAD)   qa: $(git -C "$here" rev-parse "$QA_REF")   node $(node -v)   $(uname -sr)"
(CI=true pnpm install --frozen-lockfile --offline >/dev/null 2>&1 || CI=true pnpm install --frozen-lockfile >/dev/null 2>&1) || { echo "pnpm install failed"; exit 2; }
git -C "$here" archive "$QA_REF" qa/c1-r17-food qa/c1-r18-food qa/c1-r21-food qa/c1-r22-food | tar -x
echo "historical assertions vs BYTE-MANIFEST (every line must say OK):"; bad=0
while read -r blob path; do got="$(git hash-object "$path" 2>/dev/null)"; if [ "$got" = "$blob" ]; then :; else echo "  CHANGED $path"; bad=1; fi; done < qa/c1-r22-food/BYTE-MANIFEST.txt
[ $bad = 0 ] && echo "  OK: $(wc -l < qa/c1-r22-food/BYTE-MANIFEST.txt | tr -d ' ') historical test/config files byte-identical"
echo "production files changed relative to the candidate (expect none):"; git status --short -- apps packages scripts experiments tools docs | sed 's/^/   /'
run() { echo "=== $1"; shift; npx vitest run "$@" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -E '^\s*×|Test Files|^\s+Tests |^(O21|C21|B21|DIRECT|H22|W22|B22) ' ; }
run "R17 original (23)" --config qa/c1-r17-food/vitest.config.ts
run "R18 probes (21)" --config qa/c1-r18-food/vitest.config.ts
run "R21 acceptance (33)" --config qa/c1-r21-food/vitest.config.ts
run "R22 acceptance (23)" --config qa/c1-r22-food/vitest.config.ts
echo "worktree kept at $T/tree"
