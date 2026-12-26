#!/usr/bin/env bash
# Gate A house-building smoke test: ONE run on a throwaway local Paper server (127.0.0.1).
# Only run it when the owner has authorized a run (see issue #81). Never commit its output.
# Usage: scripts/smoke/run-smoke.sh /path/to/paper-1.21.11.jar [port] [workdir]
set -euo pipefail
JAR="${1:?path to a Paper 1.21.11 paper.jar}"
PORT="${2:-25621}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$REPO/scripts/smoke/local-only.sh"
. "$REPO/scripts/smoke/on-a-mac.sh"
WORK="${3:-$(mktemp -d)}"
SRC="$REPO/apps/orchestrator/src/zz-gate-a-fixture.tmp.ts"

mkdir -p "$WORK/server"
cp "$JAR" "$WORK/server/paper.jar"
printf 'eula=true\n' > "$WORK/server/eula.txt"
printf '%s\n' server-ip=127.0.0.1 "server-port=$PORT" online-mode=false level-name=smoke-world \
  spawn-protection=0 enable-rcon=false enable-query=false white-list=false max-players=4 \
  view-distance=6 simulation-distance=6 > "$WORK/server/server.properties"
keep_server_local "$WORK/server"

cp "$REPO/scripts/smoke/gate-a-fixture.ts.txt" "$SRC"   # temporary, never commit; removed below
trap 'rm -f "$SRC"' EXIT
cd "$REPO/apps/orchestrator"
stay_awake
set +e
SMOKE_DIR="$WORK" MINECRAFT_HOST=127.0.0.1 MINECRAFT_PORT="$PORT" MINECRAFT_AUTH_MODE=offline \
  DATABASE_PATH="$WORK/smoke.sqlite" PAPER_DIR="$WORK/server" LLM_ENABLED=false OLLAMA_ENABLED=false \
  with_time_limit 3000 all npx tsx src/zz-gate-a-fixture.tmp.ts > "$WORK/fixture-stdout.log" 2>&1
echo "exit=$?" >> "$WORK/fixture-stdout.log"
echo "Logs: $WORK/fixture-stdout.log and $WORK/fixture-events.jsonl"
echo "Report: blocks placed (verify_blocks), deaths, [diag ...] lines. Then delete $WORK (world + server copy)."
