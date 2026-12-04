#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
OUT="${1:-artifacts/v1/action-audit.json}"
mkdir -p "$(dirname "$OUT")"
set +e
pnpm exec vitest run --config qa/action-audit/vitest.config.ts --maxWorkers=2 \
  --reporter=default --reporter=json --outputFile="$OUT"
VITEST_EXIT=$?
set -e
node tools/ci/classify-action-audit.mjs "$OUT"
CLASSIFY_EXIT=$?
if [ "$CLASSIFY_EXIT" -ne 0 ]; then
  echo "action-audit adjudication: RELEASE_BLOCKER or incomplete run (vitest exit $VITEST_EXIT)"
  exit 1
fi
if [ "$VITEST_EXIT" -ne 0 ]; then
  echo "action-audit: vitest reported failures; all classified non-blocking (historical/deferred)"
fi
exit 0