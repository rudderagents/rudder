#!/bin/bash
here=$(cd "$(dirname "$0")" && pwd)
log="$HOME/Library/Logs/Rudder"
label=${RUDDER_LAUNCHD_LABEL:-com.zysuccess.rudderd}
case "$here" in
  */.Trash/*|*/.Trashes/*)
    [ -d "$log" ] && echo "rudderd-login: refusing to run from Trash ($here); unloading $label" >>"$log/$label.err.log" 2>/dev/null || true
    launchctl=${RUDDER_LAUNCHCTL:-/bin/launchctl}
    "$launchctl" bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
    exit 0
    ;;
esac
mkdir -p "$log"
[ "$RUDDER_DEV" = 1 ] && export RUDDER_HOME="$HOME/Library/Application Support/Rudder-Dev" RUDDER_PORT=7759
exec >>"$log/$label.out.log" 2>>"$log/$label.err.log"
shell=${SHELL:-$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk '{print $2}')}
[ -x "$shell" ] || exec "$here/rudderd"

# The login shell runs once, time-boxed, and dumps its environment (the user's PATH and exports, like `rudder install`)
# to a private file that the wrapper itself exports before exec'ing rudderd directly. Startup files that exit non-zero or
# hang would otherwise keep rudderd from ever starting; on failure rudderd starts on launchd's PATH plus the usual
# tool directories, and the reason is logged. The probe runs in its own process group so a timeout kills its children too.
# Whole seconds only; anything else would make the loop's arithmetic abort the wrapper (a KeepAlive restart loop).
# Leading zeros go first: sh reads 08 as a bad octal number. Zero means the default.
limit=10
case "${RUDDER_LOGIN_SHELL_TIMEOUT:-}" in
  ''|*[!0-9]*) ;;
  *) given=$RUDDER_LOGIN_SHELL_TIMEOUT
     while [ "${given#0}" != "$given" ]; do given=${given#0}; done
     [ -n "$given" ] && limit=$given ;;
esac
# mktemp creates the file 0600 under the per-user $TMPDIR, atomically and without following links.
envfile=$(mktemp -t rudderd-env) || exec "$here/rudderd"
errfile=$(mktemp -t rudderd-err) || { /bin/rm -f "$envfile"; exec "$here/rudderd"; }
set -m
RUDDER_ENV_OUT="$envfile" "$shell" -lic '/usr/bin/env -0 >"$RUDDER_ENV_OUT"' >/dev/null 2>"$errfile" </dev/null &
pid=$!
set +m
trap '/bin/rm -f "$envfile" "$errfile"; kill -9 -- -"$pid" 2>/dev/null; exit 143' TERM INT HUP
ticks=0 why=""
while kill -0 "$pid" 2>/dev/null; do
  if [ "$ticks" -ge $((limit * 5)) ]; then
    kill -9 -- -"$pid" 2>/dev/null
    why="timed out after ${limit}s"
    break
  fi
  sleep 0.2
  ticks=$((ticks + 1))
done
wait "$pid"; status=$?
errors=$(tail -n 5 "$errfile" 2>/dev/null); /bin/rm -f "$errfile"
if [ -z "$why" ] && [ "$status" -ne 0 ]; then why="exit $status"; fi
if [ -z "$why" ] && ! { [ -s "$envfile" ] && tr '\0' '\n' <"$envfile" | grep -q '^PATH='; }; then why="no PATH printed"; fi
if [ -n "$why" ]; then
  /bin/rm -f "$envfile"
  trap - TERM INT HUP
  PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin"; export PATH
  echo "rudderd-login: could not read PATH from the login shell ($shell -lic, $why); starting rudderd with PATH=$PATH" >&2
  [ -n "$errors" ] && printf '%s\n' "$errors" >&2
  exec "$here/rudderd"
fi
# Loaded here, before exec: Bun.which / Bun.spawn only see the environment a process was started with.
# `export "NAME=value"` evaluates nothing, so values with newlines, quotes or $() pass through intact.
while IFS= read -r -d '' kv; do
  name=${kv%%=*}
  case "$kv" in *=*) ;; *) continue ;; esac
  case "$name" in
    ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;;
    RUDDER_HOME|RUDDER_PORT|RUDDER_LAUNCHD_LABEL|RUDDER_DEV|RUDDER_BUNDLED_APP|RUDDER_LAUNCHCTL|RUDDER_ENV_OUT|PWD|OLDPWD|SHLVL|_) continue ;;
  esac
  command export "$kv" 2>/dev/null || :
done <"$envfile"
/bin/rm -f "$envfile"
trap - TERM INT HUP
exec "$here/rudderd"
