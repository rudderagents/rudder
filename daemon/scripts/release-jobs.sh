# Shared by the two release scripts after they enter the daemon directory.
validate_arch_jobs() {
  case "$1" in
    1|2) ;;
    *) echo "RUDDER_CLI_ARCH_JOBS must be 1 or 2" >&2; return 1 ;;
  esac
}

cancel_arch_jobs() {
  # POSIX shells start asynchronous jobs with SIGINT ignored. Signal those
  # workers and the tools they started, without touching the caller's other jobs.
  for release_pid in $release_pids; do
    release_descendants=$(ps -A -o pid= -o ppid= | awk -v root="$release_pid" '
      { children[$2] = children[$2] " " $1 }
      function visit(parent, nodes, count, i) {
        count = split(children[parent], nodes)
        for (i = 1; i <= count; i++) {
          if (nodes[i] != "") { visit(nodes[i]); print nodes[i] }
        }
      }
      END { visit(root) }') || release_descendants=
    kill -TERM $release_descendants "$release_pid" 2>/dev/null || :
  done
  for release_pid in $release_pids; do
    wait "$release_pid" 2>/dev/null || :
  done
  exit "$1"
}

run_arch_jobs() {
  release_pids=
  trap 'cancel_arch_jobs 130' INT
  trap 'cancel_arch_jobs 143' TERM
  ( "$2" "$3" ) &
  release_first_pid=$!
  release_pids=$release_first_pid
  release_first_status=0
  release_second_status=0
  if [ "$1" = "1" ] || [ "$#" -lt 4 ]; then
    wait "$release_first_pid" || release_first_status=$?
    if [ "$release_first_status" -ne 0 ] || [ "$#" -lt 4 ]; then
      trap - INT TERM
      return "$release_first_status"
    fi
    release_pids=
  fi

  ( "$2" "$4" ) &
  release_second_pid=$!
  release_pids="${release_pids:+$release_pids }$release_second_pid"
  if [ "$1" = "2" ]; then
    wait "$release_first_pid" || release_first_status=$?
    release_pids=$release_second_pid
  fi
  wait "$release_second_pid" || release_second_status=$?
  trap - INT TERM
  if [ "$release_first_status" -ne 0 ]; then
    return "$release_first_status"
  fi
  return "$release_second_status"
}

release_phase() {
  printf 'RUDDER_PHASE %s\n' "$*" >&2
}
