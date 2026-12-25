#!/usr/bin/env bash
# Body test course: one body through small fixed stations on a throwaway local Paper server (127.0.0.1).
# Only run it when the owner has authorized a run. Never commit its output. See README.md here.
# Usage: scripts/smoke/run-body-course.sh /path/to/paper-1.21.11.jar [station ...]
#        scripts/smoke/run-body-course.sh --list
# BODY_COURSE_PORT: another port than 25631. BODY_COURSE_RESULT: another file for the result.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$REPO/scripts/smoke/local-only.sh"
MAIN=packages/agent-core/src/testing/body-course-run.ts
# Git Bash: Node needs C:/..., not /c/...
native() { if command -v cygpath > /dev/null; then cygpath -m "$1"; else printf '%s\n' "$1"; fi; }

FIRST="${1:?path to a Paper 1.21.11 paper.jar, or --list}"
shift
if [ "$FIRST" = --list ]; then
  cd "$REPO"
  exec node --import tsx "$MAIN" check
fi
[ -f "$FIRST" ] || { echo "No such file: $FIRST" >&2; exit 2; }
JAR="$(cd "$(dirname "$(native "$FIRST")")" && pwd)/$(basename "$(native "$FIRST")")"
RESULT="$(native "${BODY_COURSE_RESULT:-$REPO/data/body-course/$(date +%Y%m%d-%H%M%S).md}")"
case "$RESULT" in /* | [A-Za-z]:*) ;; *) RESULT="$(native "$PWD")/$RESULT" ;; esac
cd "$REPO"
# A misspelled station ends here, before anything is started.
node --import tsx "$MAIN" check "$@" > /dev/null

export COURSE_PORT="${BODY_COURSE_PORT:-25631}" COURSE_RESULT="$RESULT"
COURSE_COMMIT="$(git rev-parse --short HEAD 2> /dev/null || echo unknown)"
[ -z "$(git status --porcelain --untracked-files=no 2> /dev/null)" ] || COURSE_COMMIT="$COURSE_COMMIT with local changes"
export COURSE_COMMIT
COURSE_DIR="$(native "$(mktemp -d)")"
export COURSE_DIR

# Whatever happens, stop this course's server and leave no world behind.
cleanup() {
  code=$?
  trap - EXIT
  trap '' INT TERM HUP
  cd "$REPO"
  node --import tsx "$MAIN" cleanup || echo "Could not check for a server that is still running." >&2
  # Windows lets go of a stopped program's files a little later.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    rm -rf "$COURSE_DIR" 2> /dev/null && break
    sleep 1
  done
  if [ -e "$COURSE_DIR" ]; then
    echo "Could not delete $COURSE_DIR (world and server copy). Please delete it." >&2
  else
    echo "Server stopped, world deleted."
  fi
  [ ! -f "$COURSE_RESULT" ] || echo "Result to post: $COURSE_RESULT (full log next to it)"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

mkdir "$COURSE_DIR/server"
cp "$JAR" "$COURSE_DIR/server/paper.jar"
printf 'eula=true\n' > "$COURSE_DIR/server/eula.txt"
printf '%s\n' server-ip=127.0.0.1 "server-port=$COURSE_PORT" online-mode=false level-name=course-world \
  level-type=minecraft:flat generate-structures=false spawn-protection=0 enable-rcon=false enable-query=false \
  white-list=false max-players=2 view-distance=6 simulation-distance=6 > "$COURSE_DIR/server/server.properties"
keep_server_local "$COURSE_DIR/server"

# The course stops itself after 17.5 minutes; `timeout` is for a program that hangs.
LIMIT=()
if command -v timeout > /dev/null; then LIMIT=(timeout --foreground --kill-after=20 1130); fi
${LIMIT[@]+"${LIMIT[@]}"} node --import tsx "$MAIN" run "$@"
