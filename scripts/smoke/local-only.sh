# Sourced by run-smoke.sh and run-body-course.sh. Two settings of Paper 1.21.11 that keep a throwaway server from
# contacting the internet by itself: the look for a newer Paper at start-up, and the bStats statistics after some minutes.
# Usage: keep_server_local /path/to/server
keep_server_local() {
  mkdir -p "$1/config" "$1/plugins/bStats"
  printf '%s\n' '_version: 31' 'update-checker:' '  enabled: false' > "$1/config/paper-global.yml"
  printf '%s\n' 'enabled: false' > "$1/plugins/bStats/config.yml"
}
