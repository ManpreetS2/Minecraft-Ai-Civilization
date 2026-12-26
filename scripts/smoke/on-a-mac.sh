# Sourced by run-smoke.sh and run-body-course.sh, for what macOS does differently. Works in its bash 3.2.

# A Mac that nobody touches goes to sleep and takes the run with it. This keeps it awake until the calling script ends.
# A closed lid still puts it to sleep.
stay_awake() {
  if [ "$(uname -s)" = Darwin ] && command -v caffeinate > /dev/null; then
    caffeinate -i -w $$ > /dev/null 2>&1 &
  fi
}

# Usage: with_time_limit SECONDS one|all command...
# Ends a command that hangs: a request to stop first, and 20 seconds later by force. `one` stops the command alone and
# leaves Ctrl+C to it; `all` also stops the programs that it started. macOS has no `timeout`, but it has Perl.
with_time_limit() {
  local seconds="$1" whom="$2"
  shift 2
  if command -v timeout > /dev/null; then
    if [ "$whom" = one ]; then
      timeout --foreground --kill-after=20 "$seconds" "$@"
    else
      timeout --kill-after=20 "$seconds" "$@"
    fi
  elif command -v perl > /dev/null; then
    perl -e '
      my ($seconds, $whom, @command) = @ARGV;
      setpgrp(0, 0) if $whom eq "all";
      my $pid = fork();
      die "cannot start a program: $!\n" unless defined $pid;
      if (!$pid) { exec { $command[0] } @command or do { warn "$command[0]: $!\n"; exit 127 } }
      my $late = 0;
      # Signals of the terminal reach the command by itself.
      $SIG{$_} = sub {} for qw(INT TERM HUP);
      $SIG{ALRM} = sub {
        kill($late ? "KILL" : "TERM", $whom eq "all" ? -$$ : $pid);
        $late = 1;
        alarm 20;
      };
      alarm $seconds;
      1 while waitpid($pid, 0) != $pid;
      my $status = $?;
      exit($late ? 124 : $status & 127 ? 128 + ($status & 127) : $status >> 8);
    ' "$seconds" "$whom" "$@"
  else
    echo "Neither timeout nor perl was found, so nothing ends this run if it hangs." >&2
    "$@"
  fi
}
