# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The terminal output every connector setup script shares (aws, azure, gcp, alibaba). This file is
# NOT run on its own: `pnpm gen:connector-permissions` writes it, verbatim, into the
# `generated:connector-ui` region of each infra/connector/<cloud>/alethia-<cloud>-setup.sh, because
# each script must stay one self-contained file a person can curl, read and run.
#
# Conventions (after Homebrew, rustup and gh):
#   - numbered steps, `==> [3/9] Creating the role`, so a person always knows how far along it is;
#   - a spinner with the elapsed time while a cloud call runs, and the reason when the script WAITS;
#   - ✓ done, ! warning, ✗ failed. Colour only on a terminal; NO_COLOR, TERM=dumb and CI turn it off,
#     and so does a pipe (the Alethia CLI reads this output through one);
#   - the cloud CLI's own chatter (preview notices, progress JSON) is kept aside and shown only when
#     the command fails, together with the command and a one-line hint;
#   - only function definitions live here. Nothing runs until the script's last line calls main, so
#     a download cut short runs nothing at all.
# Everything is bash 3.2 (macOS) compatible: no mapfile, no associative arrays, no ${var,,}.

# Sets up colour, glyphs, the scratch directory and the exit/interrupt handlers. Called first by main.
ui_init() {
  UI_STEP=0
  UI_TOTAL="${UI_TOTAL:-0}"
  UI_STEP_TITLE=""
  UI_T0="${SECONDS}"
  UI_SPIN_PID=""
  UI_HINT=""
  UI_FINISHED=0
  UI_TTY=0
  if [ -t 1 ] && [ "${TERM:-dumb}" != dumb ]; then UI_TTY=1; fi
  if [ "${UI_TTY}" = 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ] && [ -z "${CI:-}" ]; then
    C_BOLD=$'\033[1m' C_DIM=$'\033[2m' C_RESET=$'\033[0m'
    C_OK=$'\033[32m' C_WARN=$'\033[33m' C_ERR=$'\033[31m' C_ACCENT=$'\033[36m'
  else
    C_BOLD="" C_DIM="" C_RESET="" C_OK="" C_WARN="" C_ERR="" C_ACCENT=""
  fi
  case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
    *[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*)
      G_OK="✓" G_WARN="!" G_ERR="✗" G_ARROW="==>" G_DOT="·"
      UI_FRAMES="⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏"
      ;;
    *)
      G_OK="ok" G_WARN="!" G_ERR="x" G_ARROW="==>" G_DOT="-"
      UI_FRAMES="| / - \\"
      ;;
  esac
  UI_TMP="$(mktemp -d 2>/dev/null || mktemp -d -t alethia)"
  trap ui_on_exit EXIT
  trap ui_on_interrupt INT TERM
}

# The title block: what is about to happen, to what, and that nothing secret is created.
ui_header() {
  printf '\n%s%sAlethia%s %s %s\n' "${C_BOLD}" "${C_ACCENT}" "${C_RESET}${C_BOLD}" "${G_DOT}" "$1${C_RESET}"
  printf '%s%s%s\n\n' "${C_DIM}" "$2" "${C_RESET}"
}

# One "label  value" line in the header block.
ui_kv() {
  printf '  %s%-14s%s %s\n' "${C_DIM}" "$1" "${C_RESET}" "$2"
}

# Starts the next numbered step.
ui_step() {
  UI_STEP=$((UI_STEP + 1))
  UI_STEP_TITLE="$1"
  local counter="[${UI_STEP}/${UI_TOTAL}]"
  if [ "${UI_TOTAL}" -le 0 ]; then counter="[${UI_STEP}]"; fi
  printf '\n%s%s%s %s%s %s%s\n' "${C_ACCENT}${C_BOLD}" "${G_ARROW}" "${C_RESET}" "${C_DIM}" "${counter}" "${C_RESET}${C_BOLD}$1" "${C_RESET}"
}

# A finished sub-task: "  ✓ text".
ui_ok() {
  printf '    %s%s%s %s\n' "${C_OK}" "${G_OK}" "${C_RESET}" "$1"
}

# A value worth reading on its own line: "    Client ID: …".
ui_detail() {
  printf '      %s%s%s\n' "${C_DIM}" "$1" "${C_RESET}"
}

# Something the person should know but that does not stop the setup.
ui_warn() {
  printf '    %s%s %s%s\n' "${C_WARN}${C_BOLD}" "${G_WARN}" "$1" "${C_RESET}" >&2
  shift
  local line
  for line in "$@"; do printf '      %s\n' "${line}" >&2; done
}

# Stops the setup with a reason and what to do about it. Before anything has changed, so no step
# counter is shown.
ui_die() {
  printf '\n%s%s %s%s\n' "${C_ERR}${C_BOLD}" "${G_ERR}" "$1" "${C_RESET}" >&2
  shift
  local line
  for line in "$@"; do printf '  %s\n' "${line}" >&2; done
  UI_FINISHED=1
  exit 1
}

# "1m 12s" / "8s" since a SECONDS reading.
ui_elapsed() {
  local s=$((SECONDS - $1))
  if [ "${s}" -ge 60 ]; then printf '%dm %02ds' $((s / 60)) $((s % 60)); else printf '%ds' "${s}"; fi
}

# A spinner in the background while the foreground works. Off a terminal (a pipe, a log) it draws
# nothing: the ✓ line that follows is the record, and a pipe has no line to redraw.
ui_spin_start() {
  local label="$1" total="${2:-}"
  if [ "${UI_TTY}" != 1 ]; then return 0; fi
  printf '\033[?25l'
  (
    trap 'exit 0' TERM
    local start="${SECONDS}" i=0 frame suffix
    set -f
    # shellcheck disable=SC2086 # the frames are split on purpose
    set -- ${UI_FRAMES}
    set +f
    while :; do
      i=$((i % $# + 1))
      eval "frame=\${${i}}"
      suffix="$((SECONDS - start))s"
      if [ -n "${total}" ]; then suffix="${suffix} of ~${total}s"; fi
      printf '\r\033[K    %s%s%s %s %s(%s)%s' "${C_ACCENT}" "${frame}" "${C_RESET}" "${label}" "${C_DIM}" "${suffix}" "${C_RESET}"
      sleep 0.1 2>/dev/null || sleep 1
    done
  ) &
  UI_SPIN_PID=$!
}

# Stops the spinner and clears its line.
ui_spin_stop() {
  if [ -n "${UI_SPIN_PID:-}" ]; then
    kill "${UI_SPIN_PID}" 2>/dev/null || true
    wait "${UI_SPIN_PID}" 2>/dev/null || true
    UI_SPIN_PID=""
    printf '\r\033[K\033[?25h'
  fi
}

# A fresh file in the scratch directory for one command's captured output.
ui_log() {
  local n=0
  while [ -e "${UI_TMP}/log.${n}" ]; do n=$((n + 1)); done
  : >"${UI_TMP}/log.${n}"
  printf '%s' "${UI_TMP}/log.${n}"
}

# Runs a command (or one of the script's functions) quietly behind a spinner: ✓ and the time it took
# on success; on failure ✗, the command, what it printed and a hint, and its exit status is returned.
# Set UI_HINT just before the call for a step-specific hint; it is cleared after every call.
# Runs in the current shell, so a function may set variables the rest of the script reads.
ui_run() {
  local label="$1" log start rc=0
  shift
  log="$(ui_log)"
  start="${SECONDS}"
  ui_spin_start "${label}"
  "$@" >"${log}" 2>&1 </dev/null || rc=$?
  ui_spin_stop
  if [ "${rc}" -eq 0 ]; then
    if [ $((SECONDS - start)) -ge 2 ]; then
      ui_ok "${label} ${C_DIM}($(ui_elapsed "${start}"))${C_RESET}"
    else
      ui_ok "${label}"
    fi
    UI_HINT=""
    return 0
  fi
  ui_failed "${label}" "${log}" "$@"
  return "${rc}"
}

# Like ui_run for an optional step: ✓ on success, and on failure nothing but the exit status, so the
# caller can say in its own words why the setup goes on without it.
ui_try() {
  local label="$1" rc=0
  shift
  ui_spin_start "${label}"
  "$@" >/dev/null 2>&1 </dev/null || rc=$?
  ui_spin_stop
  if [ "${rc}" -eq 0 ]; then ui_ok "${label}"; fi
  return "${rc}"
}

# Like ui_run without the spinner or the ✓, for a query whose stdout is the answer:
#   ui_capture TENANT_ID az account show --query tenantId -o tsv
# stderr is kept aside and shown only on failure.
ui_capture() {
  local __ui_var="$1" __ui_log __ui_out __ui_rc=0
  shift
  __ui_log="$(ui_log)"
  __ui_out="$("$@" 2>"${__ui_log}" </dev/null)" || __ui_rc=$?
  if [ "${__ui_rc}" -ne 0 ]; then
    ui_failed "" "${__ui_log}" "$@"
    return "${__ui_rc}"
  fi
  printf -v "${__ui_var}" '%s' "${__ui_out}"
  UI_HINT=""
}

# Waits on purpose, and says why: a spinner counting up to the expected time.
ui_wait() {
  local label="$1" seconds="$2" start="${SECONDS}"
  if [ -n "${3:-}" ]; then ui_detail "$3"; fi
  if [ "${UI_TTY}" != 1 ]; then ui_detail "${label} (${seconds}s)..."; fi
  ui_spin_start "${label}" "${seconds}"
  sleep "${seconds}"
  ui_spin_stop
  ui_ok "${label} ${C_DIM}($(ui_elapsed "${start}"))${C_RESET}"
}

# The failure report for ui_run/ui_capture: the command, the last of its output, and a hint.
ui_failed() {
  local label="$1" log="$2" cmd
  shift 2
  cmd="$*"
  if [ "${#cmd}" -gt 160 ]; then cmd="${cmd:0:157}..."; fi
  {
    if [ -n "${label}" ]; then
      printf '    %s%s %s%s\n' "${C_ERR}${C_BOLD}" "${G_ERR}" "${label}" "${C_RESET}"
    fi
    # A command is shown as typed; a function of the script is not a command anyone can re-run.
    if [ "$(type -t "$1" 2>/dev/null)" != function ]; then
      printf '      %s$ %s%s\n' "${C_DIM}" "${cmd}" "${C_RESET}"
    fi
    # The cloud CLI's own output, minus its preview notices, which are never the cause.
    if [ -s "${log}" ]; then
      grep -v -E 'is in preview and under development|is experimental and under development' "${log}" \
        | tail -n 15 | sed 's/^/      | /' || true
    fi
    local hint="${UI_HINT:-${UI_HINT_DEFAULT:-}}"
    if [ -n "${hint}" ]; then
      printf '      %sHint:%s %s\n' "${C_BOLD}" "${C_RESET}" "${hint}"
    fi
  } >&2
}

# The closing block: how long it took, the values, and what to do next.
ui_done() {
  UI_FINISHED=1
  printf '\n%s%s %s%s %s(%s)%s\n\n' "${C_OK}${C_BOLD}" "${G_OK}" "$1" "${C_RESET}" "${C_DIM}" "$(ui_elapsed "${UI_T0}")" "${C_RESET}"
}

# Says where a failed run stopped and that the same command picks it up; cleans the scratch dir.
ui_on_exit() {
  local rc=$?
  ui_spin_stop
  if [ -n "${UI_TMP:-}" ] && [ -d "${UI_TMP}" ]; then rm -rf "${UI_TMP}"; fi
  if [ "${rc}" -ne 0 ] && [ "${UI_FINISHED:-0}" != 1 ] && [ "${UI_STEP:-0}" -gt 0 ]; then
    printf '\n%s%s Setup stopped at step %s/%s: %s%s\n' "${C_ERR}${C_BOLD}" "${G_ERR}" "${UI_STEP}" "${UI_TOTAL}" "${UI_STEP_TITLE}" "${C_RESET}" >&2
    printf '  Fix the cause above, then run the same command again: every step checks what already\n  exists and carries on from there.\n' >&2
  fi
  return "${rc}"
}

# Ctrl-C: stop the spinner, say so, exit 130.
ui_on_interrupt() {
  ui_spin_stop
  printf '\n' >&2
  ui_warn "Interrupted. Run the same command again to finish; it carries on from where it stopped."
  UI_FINISHED=1
  exit 130
}

# The value after a flag, or a clear error when it is missing.
ui_flag_value() {
  if [ -z "${2:-}" ] || [ "${2#-}" != "${2}" ]; then
    ui_die "${1} needs a value." "Run with --help to see every option."
  fi
  printf '%s' "$2"
}

# The Alethia OIDC issuer (`--issuer <url>`, ALETHIA_ISSUER_URL or the positional form) must be an
# https:// URL with a plain host: the cloud is about to trust tokens it signs, the TLS certificate of
# that host is what AWS and Alibaba pin, and the one-time --pair code is posted to it. A plain-http
# issuer would hand both to anyone on the path, so it is refused before any cloud call and before the
# code leaves the shell. There is no override: every cloud fetches the issuer's discovery document
# over the public internet, so a local http issuer could not work anyway.
#   ui_issuer_check "${ISSUER_URL}"
ui_issuer_check() {
  local issuer="$1"
  local re='^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~%/-]*)?$'
  if [[ ! "${issuer}" =~ ${re} ]]; then
    ui_die "The issuer must be an https:// URL, like https://alethialabs.io/api/oidc (got: ${issuer})." \
      "The cloud trusts tokens this issuer signs, and the --pair code is sent to it, so plain http is refused." \
      "Copy the setup command from the Alethia connect sheet again, or pass your console's https issuer with --issuer."
  fi
}

# Connector auto-pairing: the one-time code the Alethia connect sheet put in the command
# (`--pair <code>`, or ALETHIA_PAIR_CODE). Shape only — whether it is still live is the console's call.
# Refused before anything changes, so a mangled command stops at once.
ui_pair_check() {
  PAIR_CODE="${PAIR_CODE:-${ALETHIA_PAIR_CODE:-}}"
  if [ -z "${PAIR_CODE}" ]; then return 0; fi
  if [[ ! "${PAIR_CODE}" =~ ^alethia_pair_[A-Za-z0-9_-]{32}$ ]]; then
    ui_die "The --pair code is not one the Alethia connect sheet makes." \
      "Copy the setup command from the connect sheet again, or leave out --pair and paste the values."
  fi
}

# A JSON string: the value quoted, with any backslash or double quote escaped. The values are ids the
# setup created (an ARN, a GUID, a project id, a resource group name), so nothing else needs escaping.
ui_json_str() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "${s}"
}

# Sends the ids this setup created to the Alethia connect sheet that showed the command, when the
# command carried --pair. Public ids only, in the request BODY (read from stdin, so neither the code
# nor the ids are in a URL or on a process list), to the issuer's own console. Best effort: on any
# failure the person copies the values as before. Sets UI_PAIRED=1 when the sheet took them.
#   ui_pair_send "${ISSUER_URL}" "${ORG_ID}" '"cloud":"aws","roleArn":"arn:…"'
ui_pair_send() {
  UI_PAIRED=0
  if [ -z "${PAIR_CODE:-}" ]; then return 0; fi
  local issuer="$1" org="$2" values="$3" url status log rc=0
  url="${issuer%/}"
  url="${url%/api/oidc}/api/connectors/pair"
  # ui_issuer_check already refused anything else; this keeps the code off plain http regardless.
  case "${url}" in
    https://*) ;;
    *) ui_warn "Not sending the values: the issuer is not https. Copy them below into the sheet instead."; return 0 ;;
  esac
  log="$(ui_log)"
  ui_spin_start "Sending the values to the Alethia connect sheet"
  status="$(printf '{"code":%s,"org":%s,"values":{%s}}' "$(ui_json_str "${PAIR_CODE}")" "$(ui_json_str "${org}")" "${values}" \
    | curl -sS -o "${log}" -w '%{http_code}' --max-time 20 \
        -X POST -H 'Content-Type: application/json' --data-binary @- "${url}" 2>/dev/null)" || rc=$?
  ui_spin_stop
  if [ "${rc}" -eq 0 ] && [ "${status}" = 200 ]; then
    UI_PAIRED=1
    ui_ok "Sent the values to the Alethia connect sheet"
    return 0
  fi
  case "${status}" in
    400) ui_warn "The connect sheet did not take the values: its one-time code is used or expired." \
      "Copy the values below into the sheet instead." ;;
    429) ui_warn "The connect sheet is busy (too many attempts). Copy the values below into it instead." ;;
    *) ui_warn "Could not reach the Alethia console to send the values. Copy them below into the sheet instead." ;;
  esac
  return 0
}

# The account the connect sheet says this setup is for (`--account <id>`, public; the sheet adds it with
# --pair). Checked against the account the cloud CLI is signed in to, BEFORE anything is created in it,
# so the ids that go back to the sheet can only be the account the person named.
#   ui_expect_account "${ACCOUNT_ID}"
ui_expect_account() {
  if [ -z "${EXPECTED_ACCOUNT:-}" ]; then return 0; fi
  if [ "$1" != "${EXPECTED_ACCOUNT}" ]; then
    ui_die "This shell is signed in to account $1, but the connect sheet names account ${EXPECTED_ACCOUNT}." \
      "Sign in to account ${EXPECTED_ACCOUNT} (or correct the account in the connect sheet), then run the command again."
  fi
}
