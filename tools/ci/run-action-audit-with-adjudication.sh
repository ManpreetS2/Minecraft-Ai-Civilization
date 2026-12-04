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
if [ "$VITEST_EXIT" -ne 0 ] || [ "$CLASSIFY_EXIT" -ne 0 ]; then
  echo "action-audit gate UNRESOLVED (vitest=$VITEST_EXIT classifier=$CLASSIFY_EXIT); Antigravity owns repairs"
  exit 1
fi
exit 0