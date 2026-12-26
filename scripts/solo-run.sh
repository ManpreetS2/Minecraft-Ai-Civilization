#!/usr/bin/env bash
# The first real solo run with Claude, in one command, for a Mac (or Linux): Atlas, 20 minutes, at most 40 requests and
# $0.25, on a throwaway Paper server at 127.0.0.1. THIS SPENDS MONEY once you have typed the name of the run.
# Usage: scripts/solo-run.sh [/path/to/paper-1.21.11.jar]      (default: server/paper.jar)
#
# It never fills in the approval: the name you type goes to the demo as CIV_APPROVE_PAID_RUN, and the demo's own checks
# decide. The key goes to the demo through a pipe, so it is in no file and no command line.
# Every start is a new run with a new name, which you approve again. It cannot continue a run.
# Kept to what bash 3.2 can do, the version on a Mac.
set +xa
set -euo pipefail
unset KEY TYPED DEMO_KEY_ATLAS CIV_APPROVE_PAID_RUN
umask 077

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$REPO/scripts/smoke/local-only.sh"
PORT=25632
DASHBOARD=3000
CLI=apps/orchestrator/src/demo/cli.ts
stop() {
  echo "$*" >&2
  exit 1
}

case "$(uname -s)" in Darwin | Linux) ;; *) stop "This script is for a Mac. On Windows, follow docs/DEMO-RUNBOOK.md." ;; esac
[ -t 0 ] || stop "Start this yourself in a Terminal window: it asks for your approval and your key."
JAR="${1:-$REPO/server/paper.jar}"
[ -f "$JAR" ] || stop "No Paper at $JAR. Download 1.21.11 build 132 from https://papermc.io/downloads/paper?version=1.21.11 and give its path."
JAR="$(cd "$(dirname "$JAR")" && pwd)/$(basename "$JAR")"
command -v node > /dev/null || stop "Node.js is missing. Install version 22 from https://nodejs.org"
command -v pnpm > /dev/null || stop "pnpm is missing. Type: npm install -g pnpm@10.13.1"
JAVA_VERSION="$(java -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n 1)" || true
[ "${JAVA_VERSION:-0}" -ge 21 ] || stop "Java 21 is missing. Install Temurin 21 from https://adoptium.net"

# One folder for the whole computer, so that a second copy of the project is refused too.
LOCK="/tmp/civ-solo-run-$(id -u)"
mkdir "$LOCK" 2> /dev/null || stop "A solo run is already going on this computer. If you are sure that none is, delete $LOCK and start again."
WORK=""
JAVA=""
PLACE=""
WATCH=""
running() { [ -n "$1" ] && kill -0 "$1" 2> /dev/null; }
# Waits until a program has ended, for at most so many seconds.
ended() {
  local left="$2"
  while running "$1"; do
    [ "$left" -gt 0 ] || return 1
    left=$((left - 1))
    sleep 1
  done
}
cleanup() {
  code=$?
  trap - EXIT
  trap '' INT TERM HUP
  # Go on whatever fails: when the window was closed, even an echo does.
  set +e
  stty echo 2> /dev/null || true
  if running "$PLACE"; then
    kill "$PLACE" 2> /dev/null || true
    ended "$PLACE" 20 || kill -9 "$PLACE" 2> /dev/null || true
  fi
  if running "$WATCH"; then kill "$WATCH" 2> /dev/null || true; fi
  if running "$JAVA"; then
    echo "Stopping the server..."
    echo stop >&4 || true
    ended "$JAVA" 45 || kill -9 "$JAVA" 2> /dev/null || true
  fi
  if [ -n "$WORK" ]; then
    rm -rf "$WORK" 2> /dev/null || { sleep 2; rm -rf "$WORK"; } || echo "Could not delete $WORK. Please delete it." >&2
    echo "Server stopped, world deleted."
  fi
  rmdir "$LOCK" 2> /dev/null || true
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

in_use() { (: < "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }
for port in $PORT $DASHBOARD; do
  ! in_use "$port" || stop "Port $port is in use by another program. Close it and start again."
done
cd "$REPO"
echo "Checking the project's packages..."
pnpm install --frozen-lockfile > /dev/null || stop "pnpm install failed. Type it yourself to see why."

# Accepting the EULA and approving the money are two separate acts. An eula.txt next to the jar is the owner's own.
if ! grep -Eqs '^[[:space:]]*eula=true[[:space:]]*$' "$(dirname "$JAR")/eula.txt"; then
  echo
  echo "Paper needs you to agree to the Minecraft EULA: https://aka.ms/MinecraftEULA"
  echo "Type yes if you have read it and agree. This does not start or approve a run."
  IFS= read -r -p "> " AGREED || AGREED=""
  [ "$AGREED" = yes ] || stop "EULA not accepted. Nothing was started and nothing was spent."
fi

RUN="solo-$(date +%Y%m%d-%H%M%S)"
[ ! -e "data/demo/$RUN" ] || stop "Run $RUN exists already. Start again."
cat << TEXT

This starts ONE paid run: Atlas plays for 20 minutes with Claude Haiku 5.5.
It costs about \$0.01, and at most \$0.25. Nothing is sent before Atlas stands in his own new world.

To approve this run, type its name: $RUN
TEXT
IFS= read -r -p "> " TYPED || TYPED=""
[ "$TYPED" = "$RUN" ] || stop "Not approved. Nothing was started and nothing was spent."
echo "Paste your Claude API key and press Enter. It does not show."
IFS= read -r -s -p "> " KEY || KEY=""
echo
case "$KEY" in sk-ant-api*) ;; *) stop "That is not a Claude Console API key (sk-ant-api...). Nothing was started and nothing was spent." ;; esac

# The Mac must not fall asleep; this ends together with the script.
if command -v caffeinate > /dev/null; then caffeinate -i -w $$ & fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/civ-solo.XXXXXX")"
mkdir "$WORK/server"
cp "$JAR" "$WORK/server/paper.jar"
printf 'eula=true\n' > "$WORK/server/eula.txt"
printf '%s\n' server-ip=127.0.0.1 "server-port=$PORT" online-mode=false level-name=solo-world spawn-protection=0 \
  difficulty=easy gamemode=survival enable-rcon=false enable-query=false white-list=false max-players=1 \
  view-distance=8 simulation-distance=8 > "$WORK/server/server.properties"
keep_server_local "$WORK/server"
mkfifo "$WORK/console"
exec 4<> "$WORK/console"
LOG="$WORK/server.log"
echo "Starting Paper with a new world. The first time this takes a few minutes..."
# Its own process group, so that Ctrl+C reaches Atlas first and the server only through "stop".
set -m
(cd "$WORK/server" && exec java -Xms1G -Xmx2G "-Dciv.solo=$RUN" -jar paper.jar --nogui < "$WORK/console" > "$LOG" 2>&1 4>&-) &
JAVA=$!
set +m

# Waits for a line in a file while a program runs: file, text, seconds, program.
heard() {
  local left="$3"
  until grep -q -- "$2" "$1" 2> /dev/null; do
    if [ "$left" -le 0 ] || ! running "$4"; then return 1; fi
    left=$((left - 1))
    sleep 1
  done
}
unspent() {
  tail -n 15 "$1" >&2 || true
  stop "$2 Nothing was spent."
}
heard "$LOG" 'Done (' 600 "$JAVA" || unspent "$LOG" "Paper did not start."

export MINECRAFT_HOST=127.0.0.1 MINECRAFT_PORT=$PORT MINECRAFT_VERSION=1.21.11 MINECRAFT_AUTH_MODE=offline
export DASHBOARD_HOST=127.0.0.1 DASHBOARD_PORT=$DASHBOARD
echo "Putting Atlas in the world. No model is asked yet..."
node --import tsx "$CLI" --place demo/demo-solo.example.json > "$WORK/place.log" 2>&1 4>&- &
PLACE=$!
heard "$WORK/place.log" 'Placement mode:' 90 "$PLACE" || unspent "$WORK/place.log" "Atlas could not join."
sleep 3
echo 'execute at Atlas unless block ~ ~ ~ minecraft:water unless block ~ ~-1 ~ minecraft:water run say Atlas stands on dry land' >&4
heard "$LOG" '\[Server\] Atlas stands on dry land' 15 "$PLACE" || unspent "$LOG" "Atlas is not on dry land. Start again for another world."
kill "$PLACE" 2> /dev/null || true
ended "$PLACE" 30 || stop "Atlas did not leave the world. Nothing was spent."
PLACE=""
echo 'time set day' >&4

DATA="data/demo/$RUN"
mkdir -p "$DATA"
if [ -e demo/demo-solo.json ]; then
  mv demo/demo-solo.json "$DATA/earlier-demo-solo.json"
  echo "Your earlier demo/demo-solo.json is now $DATA/earlier-demo-solo.json"
fi
RUN="$RUN" node -e '
  const fs = require("node:fs");
  const demo = JSON.parse(fs.readFileSync("demo/demo-solo.example.json", "utf8"));
  demo.runId = process.env.RUN;
  demo.paidRequests = {
    ownerApprovalReference: "the owner typed " + process.env.RUN + " in scripts/solo-run.sh",
    maxRequests: 40,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  };
  fs.writeFileSync("demo/demo-solo.json", JSON.stringify(demo, null, 2) + "\n");
'

echo "Starting. Watch Atlas at http://127.0.0.1:$DASHBOARD (nobody else can join this server). Ctrl+C stops the run early."
echo "If something must be fixed, press Ctrl+C and start this script again: that is a new run with its own approval."
# During the run Ctrl+C is for the demo. The report below comes anyway.
trap : INT
code=0
# Without its server Atlas would only try to come back until the time is up. So when Paper ends, end the run in the normal way.
# The demo writes its process number first, because Ctrl+C needs it to stay in the foreground.
(
  while running "$JAVA"; do sleep 1; done
  : > "$WORK/crashed"
  echo
  echo "Paper stopped by itself, so this run ends now. Atlas asks Claude nothing more. The report follows..."
  until [ -s "$WORK/demo.pid" ]; do sleep 1; done
  kill "$(cat "$WORK/demo.pid")" 2> /dev/null
) 4>&- &
WATCH=$!
READ_KEY='data:text/javascript,import{readFileSync}from"node:fs";process.env.DEMO_KEY_ATLAS=readFileSync(0,"utf8")'
printf '%s' "$KEY" | CIV_APPROVE_PAID_RUN="$TYPED" \
  sh -c 'echo $$ > "$0" && exec "$@"' "$WORK/demo.pid" \
  node --import tsx --import "$READ_KEY" "$CLI" demo/demo-solo.json 4>&- || code=$?
unset KEY
kill "$WATCH" 2> /dev/null || true
WATCH=""
if [ -e "$WORK/crashed" ]; then
  code=1
  cp "$LOG" "$DATA/server.log" || true
  echo "The last lines of Paper's log (all of it: $REPO/$DATA/server.log):"
  tail -n 15 "$LOG" || true
fi
if [ -f "$DATA/civilization.sqlite" ]; then
  echo
  node --import tsx apps/orchestrator/src/run-report.ts "$DATA/civilization.sqlite" | tee "$DATA/report.txt" || true
  echo
  echo "Report: $REPO/$DATA/report.txt"
fi
exit "$code"
