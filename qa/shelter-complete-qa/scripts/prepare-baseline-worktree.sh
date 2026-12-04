#!/usr/bin/env bash
# Disposable baseline tree for T3 validator matrix (d9acdf5). Does not modify the caller checkout.
set -euo pipefail
BASELINE_SHA="${SHELTER_QA_BASELINE_SHA:-d9acdf528b6425aa689cb5c675fb9f8e7f63326d}"
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PARENT="${SHELTER_QA_BASELINE_PARENT:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}}"
WT="$PARENT/civ-shelter-qa-baseline-$$"
git -C "$ROOT" worktree add --detach "$WT" "$BASELINE_SHA" >/dev/null
echo "$WT"