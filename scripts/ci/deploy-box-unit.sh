#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Run a script on the production box as a DETACHED transient systemd unit, and follow it over fresh
# ssh connections (#9546). Sourced by scripts/ci/deploy-console-assemble-env.sh.
#
# WHY. The deploy reaches the box only through the Cloudflare Tunnel, and the tunnel runs in a
# container the deploy itself manages. On 2026-12-17 the deploy ran as `ssh … bash -s`: `up -d`
# recreated cloudflared, the session dropped, compose got SIGHUP mid-`up`, and production was down
# for over an hour. Here the ssh session only STARTS the work. The unit runs under systemd, owns
# its own log and exit code, and nothing a dropped connection does can reach it. The runner polls
# with fresh connections, retrying with backoff through a tunnel restart, bounded overall.
#
#   source scripts/ci/deploy-box-unit.sh
#   deploy_unit_start <unit> <script> [KEY=VALUE …]   # upload, refuse a concurrent deploy, start
#   deploy_unit_wait <unit>                          # stream the log; return the unit's exit code
#
# ON THE BOX, under /opt/alethia/deploy-logs (DEPLOY_UNIT_DIR):
#   <unit>.sh       the uploaded script         <unit>.run.sh   this file, the unit's wrapper
#   <unit>.log      stdout+stderr of the script <unit>.rc       its exit code, written atomically last
# The newest 60 files are kept (20 deploys); older ones are removed at the next start.
#
# Callers set SSHOPTS and HOST, as for every other ssh in the deploy. Knobs (all optional):
#   DEPLOY_UNIT_TIMEOUT   overall bound on the wait, seconds (default 2700 — 45 minutes)
#   DEPLOY_UNIT_POLL      seconds between polls of a running unit (default 5)
#   DEPLOY_UNIT_UNREACHABLE  give up after this many seconds with no answer at all (default 900):
#                         a tunnel restart costs seconds, so fifteen minutes of silence means the
#                         tunnel is down, and waiting out the whole bound would only delay the page
#   DEPLOY_UNIT_SSH       the ssh command (the self-test's stub)
#
# Nothing here prints a secret: the unit's log is what the inline `ssh … bash -s` used to print.
#
#   bash scripts/ci/deploy-box-unit.sh --run <script> <log> <rc>   # on the box: the unit's ExecStart
#   bash scripts/ci/deploy-box-unit.sh --self-test                 # hermetic: stub ssh + systemctl

DEPLOY_UNIT_DIR="${DEPLOY_UNIT_DIR:-/opt/alethia/deploy-logs}"
DEPLOY_UNIT_NAME_RE='^alethia-deploy-[A-Za-z0-9_.-]{1,200}$'
DEPLOY_UNIT_ENV_RE='^[A-Z][A-Z0-9_]*=[A-Za-z0-9_.:/-]*$'

# One ssh to the box, bounded, with keepalives so a dead tunnel is noticed in ~30s, not never.
# $1 remote command; stdin is passed through.
_du_ssh() {
  local -a bound=()
  command -v timeout >/dev/null 2>&1 && bound=(timeout 90)
  # shellcheck disable=SC2086 # SSHOPTS is a word list, as everywhere in the deploy
  "${bound[@]}" ${DEPLOY_UNIT_SSH:-ssh} $SSHOPTS -o ConnectTimeout=20 -o ServerAliveInterval=10 \
    -o ServerAliveCountMax=3 -o BatchMode=yes "root@${HOST}" "$1"
}

# Upload <script> and this wrapper, refuse while another deploy unit is running, and start <unit>.
# $1 unit, $2 local script, $3… KEY=VALUE for the unit's environment (no shell metacharacters).
deploy_unit_start() {
  local unit="$1" script="$2" kv setenv="" d="$DEPLOY_UNIT_DIR"
  shift 2
  [[ "$unit" =~ $DEPLOY_UNIT_NAME_RE ]] || { echo "::error::not a deploy unit name: $unit" >&2; return 1; }
  [ -f "$script" ] || { echo "::error::no script to run at $script" >&2; return 1; }
  for kv in "$@"; do
    [[ "$kv" =~ $DEPLOY_UNIT_ENV_RE ]] || { echo "::error::refusing unit environment entry ${kv%%=*}: only [A-Za-z0-9_.:/-] values cross to the box" >&2; return 1; }
    setenv="$setenv --setenv=$kv"
  done
  # A deploy unit still running — a previous run that timed out waiting, or one started by hand —
  # would race this one on the same compose project. Refuse; the workflow's concurrency group
  # cannot see a unit that outlived its run.
  local running
  running="$(_du_ssh "mkdir -p '$d' && chmod 700 '$d' && systemctl list-units --type=service --state=active,activating,deactivating --no-legend --plain 'alethia-deploy-*' | awk '{print \$1}'")" || {
    echo "::error::could not reach the box to start the deploy unit" >&2; return 1; }
  if [ -n "$running" ]; then
    echo "::error::another deploy unit is still running on the box: $(printf '%s' "$running" | tr '\n' ' ')— read its log in $d, and re-run once it has finished" >&2
    return 1
  fi
  _du_ssh "cat > '$d/$unit.sh' && chmod 700 '$d/$unit.sh'" < "$script" || { echo "::error::could not upload the deploy script" >&2; return 1; }
  _du_ssh "cat > '$d/$unit.run.sh' && chmod 700 '$d/$unit.run.sh'" < "${BASH_SOURCE[0]}" || { echo "::error::could not upload the unit wrapper" >&2; return 1; }
  # Keep the newest 60 files (20 deploys); the ones just written are the newest.
  _du_ssh "cd '$d' && ls -1t alethia-deploy-* 2>/dev/null | tail -n +61 | xargs -r rm -f --" || true
  # --collect: the unit is garbage-collected even when it fails, so the name is free again.
  # HOME is set because a system unit has none, and docker reads the registry login from it.
  # No `$` is in the command line, so systemd's own variable expansion has nothing to act on.
  _du_ssh "systemd-run --quiet --unit='$unit' --collect --description='Alethia production deploy' --setenv=HOME=/root$setenv /bin/bash '$d/$unit.run.sh' --run '$d/$unit.sh' '$d/$unit.log' '$d/$unit.rc'" || {
    echo "::error::systemd-run refused to start $unit" >&2; return 1; }
  echo "deploy unit $unit started on the box; its log is $d/$unit.log"
}

# Follow <unit>: forward its log as it grows, return its exit code. Every poll is a fresh ssh, so a
# tunnel restart costs a few failed polls, never the deploy. Never stops the unit.
# $1 unit
deploy_unit_wait() {
  local unit="$1" d="$DEPLOY_UNIT_DIR" LC_ALL=C
  local timeout="${DEPLOY_UNIT_TIMEOUT:-2700}" poll="${DEPLOY_UNIT_POLL:-5}" unreachable="${DEPLOY_UNIT_UNREACHABLE:-900}"
  local last_ok=$SECONDS deadline=$((SECONDS + timeout)) offset=0 fails=0 gone=0 delay tmp header st rc size body out rest sshrc
  tmp="$(mktemp)"
  while :; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "::error::gave up waiting for $unit after ${timeout}s. It was NOT stopped and may still be running: read $d/$unit.log and $d/$unit.rc on the box before re-running." >&2
      rm -f "$tmp"; return 124
    fi
    # Order matters: the unit's state, then its rc, then the log size. An rc read means the log is
    # complete; an inactive unit read before a missing rc means the rc will never come.
    sshrc=0
    _du_ssh "u='$unit'; d='$d'; o=$offset
st=\$(systemctl is-active \"\$u\" 2>/dev/null || true)
rc=\$(cat \"\$d/\$u.rc\" 2>/dev/null || true)
sz=\$(wc -c < \"\$d/\$u.log\" 2>/dev/null || echo 0); sz=\$((sz + 0))
printf 'DEPLOY-UNIT-STATE %s %s %s\n' \"\${st:-unknown}\" \"\${rc:--}\" \"\$sz\"
[ \"\$sz\" -le \"\$o\" ] || tail -c +\$((o + 1)) \"\$d/\$u.log\" | head -c \$((sz - o))" > "$tmp" 2>/dev/null || sshrc=$?
    header="$(head -n1 "$tmp")"
    if [[ "$header" =~ ^DEPLOY-UNIT-STATE\ ([a-z-]+)\ (-|[0-9]+)\ ([0-9]+)$ ]]; then
      st="${BASH_REMATCH[1]}"; rc="${BASH_REMATCH[2]}"; size="${BASH_REMATCH[3]}"
      # Everything after the header line is log; it may be cut short by a dropped connection.
      body="$(tail -c +$((${#header} + 2)) "$tmp"; printf x)"; body="${body%x}"
      if [ "$sshrc" = 0 ] && [ "$rc" != "-" ]; then
        out="$body"; rest=""
      elif [[ "$body" == *$'\n'* ]]; then
        # Forward whole lines only, so a `::error::` line is never split across two polls.
        rest="${body##*$'\n'}"; out="${body%"$rest"}"
      else
        out=""; rest="$body"
      fi
      printf '%s' "$out"
      offset=$((offset + ${#out}))
      if [ "$sshrc" = 0 ]; then
        fails=0; last_ok=$SECONDS
        if [ "$rc" != "-" ]; then
          [ "$offset" -ge "$size" ] || { sleep 1; continue; }
          rm -f "$tmp"
          # A log whose last line has no newline still ends on its own line here.
          [ -z "$out" ] || [[ "$out" == *$'\n' ]] || echo
          if [ "$rc" = 0 ]; then echo "deploy unit $unit finished: exit 0"; else echo "::error::deploy unit $unit failed: exit $rc (log above; on the box: $d/$unit.log)"; fi
          return "$rc"
        fi
        case "$st" in
          active|activating|deactivating|reloading) gone=0 ;;
          *)
            gone=$((gone + 1))
            if [ "$gone" -ge 3 ]; then
              echo "::error::deploy unit $unit is $st and wrote no exit code: it was killed (OOM, reboot, a stop by hand) or never ran. Read $d/$unit.log on the box." >&2
              rm -f "$tmp"; return 1
            fi ;;
        esac
        sleep "$poll"; continue
      fi
    fi
    # No answer, or a cut-off one: the tunnel is restarting, or the box is busy. Back off and retry.
    fails=$((fails + 1))
    if [ $((SECONDS - last_ok)) -ge "$unreachable" ]; then
      echo "::error::no answer from the box for $((SECONDS - last_ok))s while waiting for $unit: the tunnel is likely down (a failed cloudflared restart?). The unit was NOT stopped; recover through the Hetzner web console and read $d/$unit.log there." >&2
      rm -f "$tmp"; return 1
    fi
    delay=$((poll * (1 << (fails < 4 ? fails : 4))))
    [ "$delay" -le 30 ] || delay=30
    echo "::warning::poll of $unit got no complete answer (attempt ${fails}, ssh exit ${sshrc}); the tunnel may be restarting. Retrying in ${delay}s; the unit keeps running either way."
    sleep "$delay"
  done
}

# ON THE BOX: the unit's ExecStart. Run <script>, send everything to <log>, write the exit code to
# <rc> atomically when it ends, however it ends short of SIGKILL.
# $1 script, $2 log, $3 rc
deploy_unit_run() {
  local script="$1" log="$2" rcfile="$3" rc=0
  rm -f "$rcfile" "$rcfile.tmp"
  bash "$script" > "$log" 2>&1 < /dev/null || rc=$?
  printf '%s\n' "$rc" > "$rcfile.tmp" && mv -f "$rcfile.tmp" "$rcfile"
  return "$rc"
}

# Hermetic: a stub ssh that runs the remote command locally, a stub systemctl/systemd-run, and
# injected connection drops. Every case must hold.
# shellcheck disable=SC2016 # the payloads are expanded on the "box", not here
deploy_unit_self_test() {
  local t failed=0
  t="$(mktemp -d)"
  mkdir -p "$t/bin" "$t/box"
  # The "box": systemctl reports a state file; systemd-run runs the command in the background and
  # flips the state file around it, as a transient unit would.
  cat > "$t/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  is-active) s="$(cat "$STUB_STATE" 2>/dev/null || echo inactive)"; echo "$s"; [ "$s" = active ] ;;
  list-units) [ "$(cat "$STUB_STATE" 2>/dev/null)" = active ] && echo "alethia-deploy-other.service loaded active running x" ; exit 0 ;;
esac
EOF
  cat > "$t/bin/systemd-run" <<'EOF'
#!/usr/bin/env bash
args=()
for a in "$@"; do
  if [ "${#args[@]}" -gt 0 ]; then args+=("$a"); continue; fi
  case "$a" in --setenv=*) export "${a#--setenv=}" ;; --*) ;; *) args+=("$a") ;; esac
done
echo active > "$STUB_STATE"
( { "${args[@]}"; } >/dev/null 2>&1; echo inactive > "$STUB_STATE" ) >/dev/null 2>&1 &
EOF
  # ssh stub: drop the connection on the polls listed in STUB_DROP (by count), else run locally.
  cat > "$t/bin/fake-ssh" <<'EOF'
#!/usr/bin/env bash
n=$(( $(cat "$STUB_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_COUNT"
for k in ${STUB_DROP:-}; do [ "$k" = "$n" ] && { echo "connection reset" >&2; exit 255; }; done
cmd="${!#}"
exec bash -c "$cmd"
EOF
  chmod +x "$t/bin/"*
  export PATH="$t/bin:$PATH" STUB_STATE="$t/state" STUB_COUNT="$t/count"
  DEPLOY_UNIT_SSH="$t/bin/fake-ssh"; SSHOPTS=""; HOST="box"; DEPLOY_UNIT_DIR="$t/box"
  DEPLOY_UNIT_POLL=0; DEPLOY_UNIT_TIMEOUT=30

  # $1 name, $2 expected rc, $3 grep the output must match ("" = none), $4 payload script body
  run_case() {
    local name="$1" want="$2" pattern="$3" payload="$4" got=0 out
    rm -rf "${DEPLOY_UNIT_DIR:?}"/* "$STUB_STATE" "$STUB_COUNT"
    printf '%s\n' "$payload" > "$t/payload.sh"
    out="$( { deploy_unit_start "alethia-deploy-test-1" "$t/payload.sh" "IMAGE_TAG=abc123" && deploy_unit_wait "alethia-deploy-test-1"; } 2>&1)" || got=$?
    # What was forwarded must be the box's log exactly: nothing lost, nothing twice.
    local forwarded boxlog
    forwarded="$(grep -vE '^(deploy unit |::warning::poll |::error::deploy unit )' <<<"$out")"
    boxlog="$(cat "$DEPLOY_UNIT_DIR/alethia-deploy-test-1.log" 2>/dev/null)"
    if [ "$got" = "$want" ] && [ "$forwarded" = "$boxlog" ] && { [ -z "$pattern" ] || grep -qE "$pattern" <<<"$out"; }; then
      echo "ok   $name"
    else
      echo "FAIL $name (exit $got, wanted $want; output:)"; printf '%s\n' "$out"; failed=$((failed + 1))
    fi
  }

  run_case "success: the log is forwarded and exit 0 returned" 0 "^line two of abc123$" \
    'echo "✓ line one"; sleep 0.3; echo "✓ é"; sleep 0.3; echo "line two of $IMAGE_TAG"'
  run_case "failure: the unit's exit code is returned" 3 "deploy unit .* failed: exit 3" \
    'echo "::error::boom"; exit 3'
  STUB_DROP="7 8 9" run_case "dropped connections mid-run are retried and the log stays whole" 0 "^after the drop$" \
    'echo before; sleep 1; echo "after the drop"'
  run_case "a partial last line is forwarded once the unit ends" 0 "no newline at the end" \
    'printf "no newline at the end"'
  # The unit "dies" without writing rc: the payload kills the wrapper's shell before it can.
  run_case "a unit that ends with no exit code fails, not hangs" 1 "wrote no exit code" \
    'kill -9 $PPID'
  echo active > "$STUB_STATE"
  local out got=0
  out="$(deploy_unit_start "alethia-deploy-test-2" "$t/payload.sh" 2>&1)" || got=$?
  if [ "$got" != 0 ] && grep -q "another deploy unit is still running" <<<"$out"; then echo "ok   a running deploy unit refuses a second start"; else echo "FAIL a running deploy unit refuses a second start ($got: $out)"; failed=$((failed + 1)); fi
  rm -f "$STUB_STATE"
  got=0; out="$(deploy_unit_start "alethia-deploy-test-3" "$t/payload.sh" 'IMAGE_TAG=a;rm -rf /' 2>&1)" || got=$?
  if [ "$got" != 0 ] && grep -q "refusing unit environment entry" <<<"$out"; then echo "ok   a shell metacharacter never crosses to the box"; else echo "FAIL metacharacter refusal ($got: $out)"; failed=$((failed + 1)); fi
  got=0; out="$(deploy_unit_start "not-a-deploy" "$t/payload.sh" 2>&1)" || got=$?
  if [ "$got" != 0 ]; then echo "ok   a unit name outside alethia-deploy-* is refused"; else echo "FAIL unit name refusal"; failed=$((failed + 1)); fi
  # The overall bound: the unit never finishes, the wait gives up and says it did not stop it.
  rm -rf "${DEPLOY_UNIT_DIR:?}"/*; echo active > "$STUB_STATE"; : > "$DEPLOY_UNIT_DIR/alethia-deploy-test-4.log"
  got=0; out="$(DEPLOY_UNIT_TIMEOUT=2 deploy_unit_wait "alethia-deploy-test-4" 2>&1)" || got=$?
  if [ "$got" = 124 ] && grep -q "NOT stopped" <<<"$out"; then echo "ok   the wait is bounded and leaves the unit running"; else echo "FAIL bounded wait ($got: $out)"; failed=$((failed + 1)); fi
  # Every poll dropped, until the bound: retried with backoff, never a false success.
  rm -f "$STUB_STATE" "$STUB_COUNT"
  got=0; out="$(STUB_DROP="$(seq -s ' ' 1 50)" DEPLOY_UNIT_TIMEOUT=3 DEPLOY_UNIT_POLL=1 deploy_unit_wait "alethia-deploy-test-4" 2>&1)" || got=$?
  if [ "$got" = 124 ] && grep -q "no complete answer" <<<"$out"; then echo "ok   an unreachable box is retried, then the wait gives up"; else echo "FAIL unreachable box ($got: $out)"; failed=$((failed + 1)); fi
  rm -f "$STUB_STATE" "$STUB_COUNT"
  got=0; out="$(STUB_DROP="$(seq -s ' ' 1 50)" DEPLOY_UNIT_TIMEOUT=60 DEPLOY_UNIT_UNREACHABLE=2 DEPLOY_UNIT_POLL=1 deploy_unit_wait "alethia-deploy-test-4" 2>&1)" || got=$?
  if [ "$got" = 1 ] && grep -q "no answer from the box for" <<<"$out"; then echo "ok   a box silent past the unreachable bound fails early"; else echo "FAIL unreachable bound ($got: $out)"; failed=$((failed + 1)); fi

  wait 2>/dev/null || true
  rm -rf "$t"
  if [ "$failed" -ne 0 ]; then echo "deploy-box-unit self-test: $failed case(s) failed"; return 1; fi
  echo "deploy-box-unit self-test: every case holds"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  case "${1:-}" in
    --run) shift; deploy_unit_run "$@"; exit $? ;;
    --self-test) deploy_unit_self_test; exit $? ;;
    *) echo "usage: $0 --run <script> <log> <rc> | --self-test (or source it)" >&2; exit 2 ;;
  esac
fi
