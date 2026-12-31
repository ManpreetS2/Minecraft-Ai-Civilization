#!/usr/bin/env bash
# The demo itself on a throwaway local Paper server (127.0.0.1), with fixed choices in place of the models. Free.
# local: no fixed choices, but the model DEMO_REHEARSAL_MODEL of this PC's Ollama, 60 seconds between decisions.
# Only run it when the owner has authorized a run. Never commit its output. See README.md here.
# Usage: scripts/smoke/run-demo-rehearsal.sh solo|duel|local /path/to/paper-1.21.11.jar
# DEMO_REHEARSAL_MINUTES (12), DEMO_REHEARSAL_COOLDOWN (10 seconds between decisions; the demo has 60),
# DEMO_REHEARSAL_PORT (25637), DEMO_REHEARSAL_DASHBOARD (3987), DEMO_REHEARSAL_SEED, DEMO_REHEARSAL_OUT (a folder).
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$REPO/scripts/smoke/local-only.sh"
. "$REPO/scripts/smoke/time-limit.sh"
MAIN=apps/orchestrator/src/demo/server-rehearsal.ts
# Git Bash: Node needs C:/..., not /c/...
native() { if command -v cygpath > /dev/null; then cygpath -m "$1"; else printf '%s\n' "$1"; fi; }

KIND="${1:?solo, duel or local}"
JAR="${2:?path to a Paper 1.21.11 paper.jar}"
case "$KIND" in solo | duel | local) ;; *) echo "Say solo, duel or local, not $KIND" >&2; exit 2 ;; esac
[ -f "$JAR" ] || { echo "No such file: $JAR" >&2; exit 2; }
JAR="$(cd "$(dirname "$JAR")" && pwd)/$(basename "$JAR")"
# Java would download Mojang's server by itself. A rehearsal reaches nothing outside this computer.
ls "$(dirname "$JAR")"/cache/mojang_*.jar > /dev/null 2>&1 || {
  echo "No cache/mojang_*.jar next to $JAR: start that Paper once by hand first, so that it has its files." >&2
  exit 2
}
cd "$REPO"
export DEMO_REHEARSAL_PORT="${DEMO_REHEARSAL_PORT:-25637}"
DEMO_REHEARSAL_OUT="$(native "${DEMO_REHEARSAL_OUT:-$REPO/data/demo-rehearsal/$KIND-$(date +%Y%m%d-%H%M%S)}")"
DEMO_REHEARSAL_DIR="$(native "$(mktemp -d)")"
export DEMO_REHEARSAL_OUT DEMO_REHEARSAL_DIR

# Whatever happens, stop this rehearsal's server and leave no world behind.
cleanup() {
  code=$?
  trap - EXIT
  trap '' INT TERM HUP
  cd "$REPO"
  node --import tsx "$MAIN" cleanup || echo "Could not check for a server that is still running." >&2
  # Windows lets go of a stopped program's files a little later.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    rm -rf "$DEMO_REHEARSAL_DIR" 2> /dev/null && break
    sleep 1
  done
  if [ -e "$DEMO_REHEARSAL_DIR" ]; then
    echo "Could not delete $DEMO_REHEARSAL_DIR (world and server copy). Please delete it." >&2
  else
    echo "Server stopped, world deleted."
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

mkdir "$DEMO_REHEARSAL_DIR/server"
cp "$JAR" "$DEMO_REHEARSAL_DIR/server/paper.jar"
# What an earlier start of this jar fetched and unpacked: without it every run downloads Mojang's server again.
for made in cache libraries versions; do
  if [ -d "$(dirname "$JAR")/$made" ]; then cp -r "$(dirname "$JAR")/$made" "$DEMO_REHEARSAL_DIR/server/"; fi
done
printf 'eula=true\n' > "$DEMO_REHEARSAL_DIR/server/eula.txt"
printf '%s\n' server-ip=127.0.0.1 "server-port=$DEMO_REHEARSAL_PORT" online-mode=false level-name=rehearsal-world \
  "level-seed=${DEMO_REHEARSAL_SEED:-20261226}" spawn-protection=0 difficulty=easy gamemode=survival enable-rcon=false \
  enable-query=false white-list=false max-players=4 view-distance=8 simulation-distance=8 \
  > "$DEMO_REHEARSAL_DIR/server/server.properties"
keep_server_local "$DEMO_REHEARSAL_DIR/server"

# A local run can be longer, and the model has to load first.
with_time_limit "$((${DEMO_REHEARSAL_MINUTES:-12} * 72 + 600))" one node --import tsx "$MAIN" "$KIND"
