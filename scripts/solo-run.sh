#!/usr/bin/env bash
# The first real solo run with Claude, in one command, for Windows (in a Git Bash window), a Mac or Linux: Atlas,
# 20 minutes, at most 40 requests and $0.25, on a throwaway Paper server at 127.0.0.1. THIS SPENDS MONEY once you have
# typed the name of the run.
# Usage: scripts/solo-run.sh [/path/to/paper-1.21.11.jar]      (default: server/paper.jar)
#        scripts/solo-run.sh --rehearsal [/path/to/paper-1.21.11.jar]
#
# --rehearsal is free. It does everything up to the paid part, stops the server, cleans up and says what worked. It asks for
# no approval and no key, and ends before the line that starts the demo with a model.
#
# It never fills in the approval: the name you type goes to the demo as CIV_APPROVE_PAID_RUN, and the demo's own checks
# decide. The key goes to the demo through a pipe, so it is in no file and no command line.
# Every start is a new run with a new name, which you approve again. It cannot continue a run.
# Kept to what bash 3.2 can do, the version on a Mac.
set +xa
set -euo pipefail
unset KEY TYPED DEMO_KEY_ATLAS CIV_APPROVE_PAID_RUN
REHEARSAL=""
GIVEN=""
umask 077
# No core file, which could hold the key.
ulimit -c 0

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$REPO/scripts/smoke/local-only.sh"
PORT=25632
DASHBOARD=3000
CLI=apps/orchestrator/src/demo/cli.ts
stop() {
  echo "$*" >&2
  exit 1
}

# Every word is looked at before anything else, so that a rehearsal asked for in any place is one, and stays one.
for word in "$@"; do
  case "$word" in
    --rehearsal) REHEARSAL=yes ;;
    -*) stop "Unknown option $word. The only one is --rehearsal. Nothing was started." ;;
    *)
      [ -z "$GIVEN" ] || stop "Give one Paper file, not two. Nothing was started."
      GIVEN="$word"
      ;;
  esac
done
readonly REHEARSAL
NO_API=""
if [ -n "$REHEARSAL" ]; then
  # Empty and exported, so that the project's .env file cannot fill them in either.
  export DEMO_KEY_ATLAS="" CIV_APPROVE_PAID_RUN="" ANTHROPIC_API_KEY="" ANTHROPIC_AUTH_TOKEN="" OPENAI_API_KEY=""
  NO_API='data:text/javascript,globalThis.fetch=()=>Promise.reject(Error("no_API_in_a_rehearsal"))'
fi

# In Git Bash, Java and Node.js are Windows programs: they cannot read a named pipe of Git Bash, and most signals just end
# them.
WINDOWS=""
case "$(uname -s)" in
  Darwin | Linux) ;;
  MINGW* | MSYS*) WINDOWS=yes ;;
  *) stop "This script is for Git Bash on Windows, a Mac or Linux." ;;
esac
[ -t 0 ] || stop "Start this yourself in a Terminal window (on Windows: Git Bash): it asks for your approval and your key."
JAR="${GIVEN:-$REPO/server/paper.jar}"
# A path copied in Explorer has \ in it.
if [ -n "$WINDOWS" ]; then JAR="$(cygpath -u "$JAR")"; fi
[ -f "$JAR" ] || stop "No Paper at $JAR. Download 1.21.11 build 132 from https://papermc.io/downloads/paper?version=1.21.11 and give its path."
JAR="$(cd "$(dirname "$JAR")" && pwd)/$(basename "$JAR")"
command -v node > /dev/null || stop "Node.js is missing. Install version 22 from https://nodejs.org"
# The same as "node" under "engines" in package.json: ^22.14.0 || >=23.6.0
NODE_VERSION="$(node --version | sed -n 's/^v\([0-9]*\)\.\([0-9]*\)\..*/\1 * 1000 + \2/p')" || true
NODE_VERSION=$((${NODE_VERSION:-0}))
if [ "$NODE_VERSION" -lt 22014 ] || { [ "$NODE_VERSION" -ge 23000 ] && [ "$NODE_VERSION" -lt 23006 ]; }; then
  stop "Node.js $(node --version) is too old. Install the newest version 22 from https://nodejs.org"
fi
command -v pnpm > /dev/null || stop "pnpm is missing. Type: npm install -g pnpm@10.13.1"
JAVA_VERSION="$(java -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n 1)" || true
[ "${JAVA_VERSION:-0}" -ge 21 ] || stop "Java 21 is missing. Install Temurin 21 from https://adoptium.net"

# One folder for the whole computer, so that a second copy of the project is refused too.
LOCK="/tmp/civ-solo-run-$(id -u)"
LOCKED=""
TERMINAL="$(stty -g)"
WORK=""
JAVA=""
PLACE=""
WATCH=""
# What a rehearsal tells at the end.
WORKED=""
worked() { WORKED="$WORKED  worked: $1
"; }
running() { [ -n "$1" ] && kill -0 "$1" 2> /dev/null; }
# Asks a Node.js program to stop in the normal way. On Windows only Ctrl+C does that.
tell_to_end() {
  if [ -n "$WINDOWS" ]; then kill -INT "$1"; else kill "$1"; fi 2> /dev/null || true
}
# Waits until a program has ended, for at most so many seconds.
ended() {
  local left="$2"
  while running "$1"; do
    [ "$left" -gt 0 ] || return 1
    left=$((left - 1))
    sleep 1
  done
}
# Throws away what still waits in the terminal, such as the rest of a paste, so that it cannot reach the owner's shell.
# Reads until nothing has come for 0.2 seconds, and at most 1024 times.
discard_input() {
  if stty -echo -icanon min 0 time 2 2> /dev/null; then
    dd of=/dev/null bs=1024 count=1024 2> /dev/null || true
  fi
  stty "$TERMINAL" 2> /dev/null || true
}
cleanup() {
  code=$?
  trap '' INT TERM HUP
  trap - EXIT
  # Go on whatever fails: when the window was closed, even an echo does.
  set +e
  if running "$PLACE"; then
    tell_to_end "$PLACE"
    ended "$PLACE" 20 || kill -9 "$PLACE" 2> /dev/null || true
  fi
  if running "$WATCH"; then kill "$WATCH" 2> /dev/null || true; fi
  if running "$JAVA"; then
    echo "Stopping the server..."
    echo stop >&4 || true
    if ended "$JAVA" 45; then
      worked "stopping the server"
    else
      kill -9 "$JAVA" 2> /dev/null || true
      [ -z "$REHEARSAL" ] || { echo "The server did not stop when told to, and was ended by force." >&2; code=1; }
    fi
  fi
  # The last writer of the server's console, so that nothing waits for it any more.
  exec 4>&-
  if [ -n "$WORK" ]; then
    if rm -rf "$WORK" 2> /dev/null || { sleep 2; rm -rf "$WORK"; }; then
      echo "Server stopped, world deleted."
      worked "deleting the world"
    else
      echo "Server stopped. Could not delete $WORK. Please delete it." >&2
      [ -z "$REHEARSAL" ] || code=1
    fi
  fi
  discard_input
  if [ -n "$REHEARSAL" ]; then
    printf '\nRehearsal:\n%s' "$WORKED"
    if [ "$code" -eq 0 ]; then
      echo "Everything worked. No AI was used and nothing was spent."
    else
      echo "It did not get through: the reason is above. No AI was used and nothing was spent."
    fi
  fi
  [ -z "$LOCKED" ] || rmdir "$LOCK" 2> /dev/null || true
  exit "$code"
}
trap cleanup EXIT
# No signal may come between making the lock and knowing that it is ours.
trap '' INT TERM HUP
if mkdir "$LOCK" 2> /dev/null; then LOCKED=yes; fi
trap 'exit 130' INT
trap 'exit 143' TERM HUP
[ -n "$LOCKED" ] || stop "A solo run is already going on this computer. If you are sure that none is, delete $LOCK and start again."

in_use() { (: < "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }
for port in $PORT $DASHBOARD; do
  ! in_use "$port" || stop "Port $port is in use by another program. Close it and start again."
done
cd "$REPO"
echo "Checking the project's packages..."
# With no terminal to ask in, pnpm stops instead of waiting for an answer to a question that nobody sees.
pnpm install --frozen-lockfile > /dev/null < /dev/null || stop "pnpm install failed. Type it yourself to see why."

# What the owner approves below is this text, so the demo file must say the same. The run uses what was read here.
CHECK='
  const demo = JSON.parse(require("node:fs").readFileSync("demo/demo-solo.example.json", "utf8"));
  const [atlas, ...others] = demo.citizens;
  const same =
    others.length === 0 && atlas.citizenName === "Atlas" && atlas.family === "claude" &&
    atlas.model === "claude-haiku-5-5" && atlas.fallback === undefined &&
    atlas.credential.env === "DEMO_KEY_ATLAS" && demo.runMinutes === 20 &&
    demo.spend.maxRequestsPerRun === 40 && atlas.limits.maxRequests === 40 &&
    demo.spend.spendAllowanceUsd === 0.25 && atlas.limits.spendAllowanceUsd === 0.25;
  if (!same) process.exit(1);
  console.log(JSON.stringify(demo));
'
DEMO="$(node -e "$CHECK" 2> /dev/null)" || stop "demo/demo-solo.example.json is not the run this script describes: Atlas, Claude Haiku 5.5, 20 minutes, 40 requests, \$0.25. Nothing was started and nothing was spent."
worked "Node.js, pnpm, Java, the ports and the demo file"

QUIT="To stop, press Ctrl+C, and then Enter if nothing happens."
# Accepting the EULA and approving the money are two separate acts. An eula.txt next to the jar is the owner's own.
if ! grep -Eqs '^[[:space:]]*eula=true[[:space:]]*$' "$(dirname "$JAR")/eula.txt"; then
  echo
  echo "Paper needs you to agree to the Minecraft EULA: https://aka.ms/MinecraftEULA"
  echo "Type yes if you have read it and agree. This does not start or approve a run."
  echo "$QUIT"
  IFS= read -r -p "> " AGREED || AGREED=""
  [ "$AGREED" = yes ] || stop "EULA not accepted. Nothing was started and nothing was spent."
fi

if [ -n "$REHEARSAL" ]; then
  RUN="rehearsal-$(date +%Y%m%d-%H%M%S)"
  echo "This is a free rehearsal: no key, no AI."
else
  RUN="solo-$(date +%Y%m%d-%H%M%S)"
  [ ! -e "data/demo/$RUN" ] || stop "Run $RUN exists already. Start again."
  cat << TEXT

This starts ONE paid run: Atlas plays for 20 minutes with Claude Haiku 5.5.
It costs about \$0.01, and at most \$0.25, for at most 40 requests. Nothing is sent before Atlas stands in his own new world.

To approve this run, type its name: $RUN
$QUIT
TEXT
  IFS= read -r -p "> " TYPED || TYPED=""
  [ "$TYPED" = "$RUN" ] || stop "Not approved. Nothing was started and nothing was spent."
  # A key copied with a line break in front starts with an empty line. Echo stays off between the lines.
  stty -echo
  echo "Paste your Claude API key and press Enter. It does not show."
  echo "$QUIT"
  for left in 4 3 2 1 0; do
    IFS= read -r -s -p "> " KEY || KEY=""
    echo
    [ -z "$KEY" ] && [ "$left" -gt 0 ] || break
    echo "That line was empty. Paste the key and press Enter."
  done
  discard_input
  # The demo refuses such a key too, but only after Paper has started.
  case "$KEY" in *[![:graph:]]*) stop "The key has a space or another stray character in it. Copy it again. Nothing was started and nothing was spent." ;; esac
  case "$KEY" in sk-ant-api* | sk-ant-usr*) ;; *) stop "That is not a Claude Console API key (sk-ant-api... or sk-ant-usr...). Nothing was started and nothing was spent." ;; esac
fi
DATA="data/demo/$RUN"

# The Mac must not fall asleep; this ends together with the script.
if command -v caffeinate > /dev/null; then caffeinate -i -w $$ & fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/civ-solo.XXXXXX")"
mkdir "$WORK/server"
cp "$JAR" "$WORK/server/paper.jar"
# Paper downloads Minecraft's own server file (55 MB) at every new start, unless an earlier start left it next to the jar.
# Paper checks that it is the right one.
for file in "$(dirname "$JAR")"/cache/mojang_*.jar; do
  [ -f "$file" ] || continue
  mkdir -p "$WORK/server/cache"
  cp "$file" "$WORK/server/cache/"
done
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
(
  exec 4>&-
  # On Windows cat reads the named pipe and gives Java a plain one.
  if [ -n "$WINDOWS" ]; then exec < <(exec cat "$WORK/console"); else exec < "$WORK/console"; fi
  cd "$WORK/server" && exec java -Xms1G -Xmx2G "-Dciv.solo=$RUN" -jar paper.jar --nogui > "$LOG" 2>&1
) &
JAVA=$!
set +m

# Waits for a line in a file while a program runs: file, text, seconds, program.
heard() {
  local left="$3"
  until grep -q -- "$2" "$1" 2> /dev/null; do
    if [ "$left" -le 0 ] || ! running "$4" || ! running "$JAVA"; then return 1; fi
    left=$((left - 1))
    sleep 1
  done
}
# The folder with Paper's log is deleted at the end, so a log that says what went wrong is copied first.
keep_log() {
  mkdir -p "$DATA"
  if cp "$LOG" "$DATA/server.log"; then echo "Paper's whole log: $REPO/$DATA/server.log" >&2; fi
}
unspent() {
  # When Paper goes, Atlas can notice it a moment before this script does.
  sleep 1
  if running "$JAVA"; then
    tail -n 15 "$1" >&2 || true
    [ "$1" = "$LOG" ] || keep_log
    stop "$2 Nothing was spent."
  fi
  tail -n 15 "$LOG" >&2 || true
  keep_log
  ! grep -q '^Failed to download' "$LOG" || stop "Paper could not download Minecraft's server file. Check the internet connection and start again. Nothing was spent."
  stop "Paper stopped by itself. The reason should be in its last lines above. Nothing was spent."
}
if ! heard "$LOG" 'Done (' 600 "$JAVA"; then
  if running "$JAVA"; then keep_log; fi
  unspent "$LOG" "Paper was not ready after 10 minutes."
fi
worked "starting Paper with a new world"

export MINECRAFT_HOST=127.0.0.1 MINECRAFT_PORT=$PORT MINECRAFT_VERSION=1.21.11 MINECRAFT_AUTH_MODE=offline
export DASHBOARD_HOST=127.0.0.1 DASHBOARD_PORT=$DASHBOARD
echo "Putting Atlas in the world. No model is asked yet..."
node ${REHEARSAL:+--import "$NO_API"} --import tsx "$CLI" --place demo/demo-solo.example.json > "$WORK/place.log" 2>&1 4>&- &
PLACE=$!
heard "$WORK/place.log" 'Placement mode:' 90 "$PLACE" || unspent "$WORK/place.log" "Atlas could not join."
worked "putting Atlas in the world"
sleep 3
# Plants that grow only under water count as water too.
DRY=""
for block in water seagrass tall_seagrass kelp kelp_plant bubble_column; do
  DRY="$DRY unless block ~ ~ ~ minecraft:$block unless block ~ ~-1 ~ minecraft:$block"
done
echo "execute at Atlas$DRY run say Atlas stands on dry land" >&4
heard "$LOG" '\[Server\] Atlas stands on dry land' 15 "$PLACE" || unspent "$LOG" "Atlas is not on dry land. Start again for another world."
worked "the check for dry land"
tell_to_end "$PLACE"
ended "$PLACE" 30 || stop "Atlas did not leave the world. Nothing was spent."
PLACE=""
running "$JAVA" || unspent "$LOG" ""
worked "taking Atlas out again"
echo 'time set day' >&4

# A rehearsal ends here. Everything below is the paid run.
if [ -n "$REHEARSAL" ]; then exit 0; fi

mkdir -p "$DATA"
if [ -e demo/demo-solo.json ]; then
  mv demo/demo-solo.json "$DATA/earlier-demo-solo.json"
  echo "Your earlier demo/demo-solo.json is now $DATA/earlier-demo-solo.json"
fi
RUN="$RUN" DEMO="$DEMO" node -e '
  const fs = require("node:fs");
  const demo = JSON.parse(process.env.DEMO);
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
  echo "Paper stopped by itself, so this run ends now. Atlas asks Claude nothing more."
  until [ -s "$WORK/demo.pid" ]; do sleep 1; done
  tell_to_end "$(cat "$WORK/demo.pid")"
) 4>&- &
WATCH=$!
printf '%s' "$KEY" | CIV_APPROVE_PAID_RUN="$TYPED" \
  sh -c 'echo $$ > "$0" && exec "$@"' "$WORK/demo.pid" \
  node --import tsx "$CLI" demo/demo-solo.json --key-stdin 4>&- || code=$?
unset KEY
kill "$WATCH" 2> /dev/null || true
WATCH=""
if [ -e "$WORK/crashed" ] || ! running "$JAVA"; then
  code=1
  echo
  echo "The last lines of Paper's log:"
  tail -n 15 "$LOG" || true
  keep_log
  echo "Paper stopped by itself: the reason should be in those lines. You cannot start it by hand for this run, whatever is said above."
  echo "When it is fixed, start this script again: that is a new run with its own approval."
fi
if [ -f "$DATA/civilization.sqlite" ]; then
  echo
  node --import tsx apps/orchestrator/src/run-report.ts "$DATA/civilization.sqlite" | tee "$DATA/report.txt" || true
  echo
  echo "Report: $REPO/$DATA/report.txt"
fi
exit "$code"
