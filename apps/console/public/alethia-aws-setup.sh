#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Keyless AWS connector setup — direct OIDC federation, no external id, no platform AWS account.
#
#   curl -fsSL https://get.alethialabs.io/aws | bash -s -- --org <organization-id>
#
# (The Alethia connect sheet shows that line with your id filled in. The long form still works:
# ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<id> bash alethia-aws-setup.sh [issuer-url].
# Run with --help for every option.)
#
# Registers, in YOUR AWS account, an IAM OIDC identity provider that trusts the Alethia issuer +
# an IAM role (AlethiaProvisionerRole) that role-trusts it, scoped to YOUR organization's connector
# subject + the audience the console mints. Alethia assumes the role via AssumeRoleWithWebIdentity with a
# short-lived minted assertion — nothing stored but the role ARN you paste back. Parity with
# infra/connector/aws/alethia-bootstrap.tf (the aws-CLI equivalent of that module / the CFN template).
#
# Run in AWS CloudShell (https://console.aws.amazon.com/cloudshell) — the aws CLI + openssl are
# preinstalled and already authenticated — or locally with `aws` configured.
#
# The whole script is function definitions until its LAST line, which calls main: a download cut
# short runs nothing.

set -euo pipefail

# >>> generated:connector-ui — from infra/connector/lib/setup-ui.sh by `pnpm gen:connector-permissions`. Edit that file, not this block.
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
# <<< generated:connector-ui

# The usage text, for --help.
usage() {
  cat <<'USAGE'
Connect an AWS account to Alethia (keyless: an IAM role trusts Alethia's OIDC issuer; no access key).

  curl -fsSL https://get.alethialabs.io/aws | bash -s -- --org <organization-id> [options]

Options:
  --org <id>         Your Alethia organization id (the connect sheet fills it in).
  --issuer <url>     A self-hosted Alethia's OIDC issuer (default https://alethialabs.io/api/oidc).
  --pair <code>      The one-time code the connect sheet adds: the values go back to the sheet.
  --account <id>     The account the connect sheet names: the setup stops in any other account.
  --no-color         Plain output (so does NO_COLOR=1, or a pipe).
  -h, --help         This text.

Run it in AWS CloudShell (https://console.aws.amazon.com/cloudshell) or anywhere the aws CLI is signed in.
USAGE
}

# Reads the SHA1 fingerprint of the last certificate the issuer presents into THUMBPRINT. AWS requires
# a thumbprint on the OIDC provider (no longer used for a well-known-CA issuer, but the API demands it).
read_issuer_thumbprint() {
  echo | openssl s_client -servername "${ISSUER_HOST}" -connect "${ISSUER_HOST}:443" -showcerts 2>/dev/null >"${TMPD}/chain.txt"
  awk -v d="${TMPD}" '/-----BEGIN CERTIFICATE-----/{n++} n{print >(d"/cert"n".pem")}' "${TMPD}/chain.txt"
  local last
  last=$(find "${TMPD}" -name 'cert*.pem' | sort | tail -1)
  if [ -z "${last}" ]; then
    echo "No certificate came back from ${ISSUER_HOST}:443." >&2
    return 1
  fi
  THUMBPRINT=$(openssl x509 -in "${last}" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr '[:upper:]' '[:lower:]')
  if [ -z "${THUMBPRINT}" ]; then
    echo "Could not read the issuer TLS thumbprint from ${ISSUER_HOST}." >&2
    return 1
  fi
}

# Creates the IAM OIDC provider unless it exists. Sets PROVIDER_OUTCOME.
ensure_oidc_provider() {
  if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${OIDC_ARN}" >/dev/null 2>&1; then
    PROVIDER_OUTCOME="already there"
    return 0
  fi
  aws iam create-open-id-connect-provider \
    --url "${ISSUER_URL}" \
    --client-id-list "${AUDIENCE}" \
    --thumbprint-list "${THUMBPRINT}" >/dev/null || return $?
  PROVIDER_OUTCOME="created"
}

# Creates the role, or rewrites its trust policy on a re-run. Sets ROLE_OUTCOME.
ensure_role() {
  if aws iam get-role --role-name "${ROLE_NAME}" >/dev/null 2>&1; then
    ROLE_OUTCOME="trust policy updated"
    aws iam update-assume-role-policy --role-name "${ROLE_NAME}" --policy-document "file://${TRUST_DOC}" >/dev/null || return $?
  else
    ROLE_OUTCOME="created"
    aws iam create-role --role-name "${ROLE_NAME}" --assume-role-policy-document "file://${TRUST_DOC}" >/dev/null || return $?
  fi
}

# Creates one managed policy, or gives it a new default version with the current document, and
# attaches it. A managed policy keeps at most five versions, so the oldest non-default one goes first.
upsert_policy() {
  local key="$1" policy_name="$2" policy_arn="$3" old_versions oldest
  if aws iam get-policy --policy-arn "${policy_arn}" >/dev/null 2>&1; then
    old_versions=$(aws iam list-policy-versions --policy-arn "${policy_arn}" \
      --query 'length(Versions[?IsDefaultVersion==`false`])' --output text) || return $?
    if [ "${old_versions}" -ge 4 ]; then
      oldest=$(aws iam list-policy-versions --policy-arn "${policy_arn}" \
        --query 'sort_by(Versions[?IsDefaultVersion==`false`], &CreateDate)[0].VersionId' --output text) || return $?
      aws iam delete-policy-version --policy-arn "${policy_arn}" --version-id "${oldest}" >/dev/null || return $?
    fi
    aws iam create-policy-version --policy-arn "${policy_arn}" \
      --policy-document "file://${TMPD}/${key}.json" --set-as-default >/dev/null || return $?
  else
    aws iam create-policy --policy-name "${policy_name}" --policy-document "file://${TMPD}/${key}.json" >/dev/null || return $?
  fi
  aws iam attach-role-policy --role-name "${ROLE_NAME}" --policy-arn "${policy_arn}" >/dev/null
}

main() {
case " $* " in *" --no-color "*) NO_COLOR=1 ;; esac
ui_init

# Flags first; the long form's env var and positional issuer still work (the Alethia CLI uses them).
ARG1=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; UI_FINISHED=1; exit 0 ;;
    --org) ORG_ARG="$(ui_flag_value "$1" "${2:-}")"; ALETHIA_CONNECTOR_SUBJECT="alethia:connector:org:${ORG_ARG#alethia:connector:org:}"; shift 2 ;;
    --issuer) ALETHIA_ISSUER_URL="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --pair) PAIR_CODE="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --account) EXPECTED_ACCOUNT="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --no-color) shift ;;
    -*) ui_die "Unknown option $1." "Run with --help to see every option." ;;
    *)
      if [ -z "${ARG1}" ]; then ARG1="$1"; else ui_die "Unexpected argument $1." "Run with --help to see every option."; fi
      shift
      ;;
  esac
done
set -- ${ARG1:+"${ARG1}"}

# The Alethia control-plane OIDC issuer this account trusts. Defaults to the hosted issuer; a
# self-hosted console passes its own (--issuer, ALETHIA_ISSUER_URL env or arg 1). MUST match
# issuerUrl() (lib/oidc/issuer.ts).
ISSUER_URL="${ALETHIA_ISSUER_URL:-${1:-https://alethialabs.io/api/oidc}}"
# The audience the Alethia issuer mints for AWS — MUST match the AWS session audience.
AUDIENCE="sts.amazonaws.com"
# This organization's connector subject. The Alethia connect sheet puts it in the command it shows
# (--org <organization id>, or ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<organization id>). The
# trust written below accepts that subject and no other, so only that Alethia organization can use it.
# MUST match connectorWorkloadSubject (packages/workload-identity/src/subject.ts).
SUBJECT="${ALETHIA_CONNECTOR_SUBJECT:-}"
SUBJECT_RE='^alethia:connector:org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
if [[ ! "${SUBJECT}" =~ ${SUBJECT_RE} ]]; then
  ui_die "Pass your Alethia organization id: --org <organization id>." \
    "Copy the setup command from the Alethia connect sheet, which fills it in for you." \
    "(The long form sets ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<organization id> instead.)"
  exit 1
fi
ui_issuer_check "${ISSUER_URL}"
ui_pair_check
if [ -n "${EXPECTED_ACCOUNT:-}" ] && [[ ! "${EXPECTED_ACCOUNT}" =~ ^[0-9]{12}$ ]]; then
  ui_die "An AWS account id is 12 digits." "Copy the setup command from the connect sheet again."
fi
ROLE_NAME="AlethiaProvisionerRole"
OIDC_HOST="${ISSUER_URL#https://}"

for bin in aws openssl; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    ui_die "'$bin' is required here." "Both are preinstalled in AWS CloudShell (https://console.aws.amazon.com/cloudshell)."
  fi
done
UI_HINT_DEFAULT="Check that 'aws sts get-caller-identity' is the account you meant and that it may manage IAM (for example AdministratorAccess or IAMFullAccess)."
UI_TOTAL=5
TMPD="${UI_TMP}/work"
mkdir -p "${TMPD}"

ui_header "Connect AWS" "Keyless: an IAM role in your account trusts Alethia's issuer. No access key is created or stored."
ui_kv "Issuer" "${ISSUER_URL}"
ui_kv "Organization" "${SUBJECT#alethia:connector:org:}"

ui_step "Your AWS account"
UI_HINT="Sign in first: in CloudShell this is automatic; locally run 'aws configure sso' or set a profile."
ui_capture ACCOUNT_ID aws sts get-caller-identity --query Account --output text
ui_ok "Account ID: ${ACCOUNT_ID}"
ui_expect_account "${ACCOUNT_ID}"
OIDC_ARN="arn:aws:iam::${ACCOUNT_ID}:oidc-provider/${OIDC_HOST}"

ui_step "The issuer's TLS thumbprint"
ISSUER_HOST=$(printf '%s' "${OIDC_HOST}" | sed -E 's#/.*##')
THUMBPRINT=""
UI_HINT="This shell must reach ${ISSUER_HOST}:443. Behind a proxy, run it in AWS CloudShell instead."
ui_run "Certificate chain of ${ISSUER_HOST}" read_issuer_thumbprint
ui_detail "Thumbprint: ${THUMBPRINT}"

ui_step "IAM OIDC identity provider"
PROVIDER_OUTCOME=""
ui_run "Provider for ${ISSUER_URL}" ensure_oidc_provider
ui_detail "${PROVIDER_OUTCOME}"

ui_step "IAM role ${ROLE_NAME}"
TRUST_DOC="${TMPD}/trust.json"
cat >"${TRUST_DOC}" <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Federated": "${OIDC_ARN}" },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "${OIDC_HOST}:aud": "${AUDIENCE}",
          "${OIDC_HOST}:sub": "${SUBJECT}"
        }
      }
    }
  ]
}
JSON
ROLE_OUTCOME=""
ui_run "Trust policy (this organization's subject only)" ensure_role
ui_detail "${ROLE_OUTCOME}"

# Least-privilege provisioning policies (replace AdministratorAccess) — scoped to exactly the services
# the project templates create. The set is VERSIONED: infra/connector/aws/permissions.json is the one
# source, written into this script, alethia-bootstrap.tf and alethia-bootstrap.yaml alike, and the
# version is stamped on the role so Alethia can tell a role made by an older script and refuse a plan
# up front instead of failing halfway through a deploy.
# >>> generated:aws-permissions — from infra/connector/aws/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
CONNECTOR_PERMISSIONS_VERSION="1"
CONNECTOR_VERSION_TAG_KEY="alethia:connector-version"
CONNECTOR_POLICIES="compute_net:ComputeNet compute_scale:ComputeScale data:Data edge:Edge iam:IAM"
cat >"${TMPD}/compute_net.json" <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ComputeClusterNetworking",
      "Effect": "Allow",
      "Action": ["ec2:Describe*","ec2:Get*","ec2:CreateVpc","ec2:DeleteVpc","ec2:ModifyVpcAttribute","ec2:AssociateVpcCidrBlock","ec2:DisassociateVpcCidrBlock","ec2:CreateSubnet","ec2:DeleteSubnet","ec2:ModifySubnetAttribute","ec2:CreateRouteTable","ec2:DeleteRouteTable","ec2:AssociateRouteTable","ec2:DisassociateRouteTable","ec2:ReplaceRouteTableAssociation","ec2:CreateRoute","ec2:DeleteRoute","ec2:ReplaceRoute","ec2:CreateInternetGateway","ec2:DeleteInternetGateway","ec2:AttachInternetGateway","ec2:DetachInternetGateway","ec2:CreateEgressOnlyInternetGateway","ec2:DeleteEgressOnlyInternetGateway","ec2:CreateNatGateway","ec2:DeleteNatGateway","ec2:AllocateAddress","ec2:ReleaseAddress","ec2:AssociateAddress","ec2:DisassociateAddress","ec2:CreateSecurityGroup","ec2:DeleteSecurityGroup","ec2:AuthorizeSecurityGroupIngress","ec2:AuthorizeSecurityGroupEgress","ec2:RevokeSecurityGroupIngress","ec2:RevokeSecurityGroupEgress","ec2:ModifySecurityGroupRules","ec2:UpdateSecurityGroupRuleDescriptionsIngress","ec2:UpdateSecurityGroupRuleDescriptionsEgress","ec2:CreateNetworkAcl","ec2:DeleteNetworkAcl","ec2:CreateNetworkAclEntry","ec2:DeleteNetworkAclEntry","ec2:ReplaceNetworkAclEntry","ec2:ReplaceNetworkAclAssociation","ec2:CreateVpcEndpoint","ec2:DeleteVpcEndpoints","ec2:ModifyVpcEndpoint","ec2:CreateFlowLogs","ec2:DeleteFlowLogs","ec2:CreateDhcpOptions","ec2:DeleteDhcpOptions","ec2:AssociateDhcpOptions","ec2:CreateNetworkInterface","ec2:DeleteNetworkInterface","ec2:AttachNetworkInterface","ec2:DetachNetworkInterface","ec2:ModifyNetworkInterfaceAttribute","ec2:AssignPrivateIpAddresses","ec2:UnassignPrivateIpAddresses","ec2:CreateNetworkInterfacePermission","ec2:DeleteNetworkInterfacePermission","ec2:CreateVpcPeeringConnection","ec2:AcceptVpcPeeringConnection","ec2:DeleteVpcPeeringConnection","ec2:ModifyVpcPeeringConnectionOptions","ec2:CreateLaunchTemplate","ec2:CreateLaunchTemplateVersion","ec2:DeleteLaunchTemplate","ec2:DeleteLaunchTemplateVersions","ec2:ModifyLaunchTemplate","ec2:RunInstances","ec2:TerminateInstances","ec2:StartInstances","ec2:StopInstances","ec2:ModifyInstanceAttribute","ec2:ModifyInstanceMetadataOptions","ec2:ModifyInstanceCapacityReservationAttributes","ec2:MonitorInstances","ec2:CreateFleet","ec2:DeleteFleets","ec2:CreatePlacementGroup","ec2:DeletePlacementGroup","ec2:CreateVolume","ec2:DeleteVolume","ec2:AttachVolume","ec2:DetachVolume","ec2:ModifyVolume","ec2:CreateSnapshot","ec2:DeleteSnapshot","ec2:RequestSpotInstances","ec2:CancelSpotInstanceRequests","ec2:CreateSpotDatafeedSubscription","ec2:CreateCapacityReservation","ec2:CreateTags","ec2:DeleteTags","eks:Describe*","eks:List*","eks:CreateCluster","eks:DeleteCluster","eks:UpdateClusterConfig","eks:UpdateClusterVersion","eks:CreateNodegroup","eks:DeleteNodegroup","eks:UpdateNodegroupConfig","eks:UpdateNodegroupVersion","eks:CreateAddon","eks:DeleteAddon","eks:UpdateAddon","eks:CreateAccessEntry","eks:DeleteAccessEntry","eks:UpdateAccessEntry","eks:AssociateAccessPolicy","eks:DisassociateAccessPolicy","eks:CreatePodIdentityAssociation","eks:DeletePodIdentityAssociation","eks:UpdatePodIdentityAssociation","eks:CreateFargateProfile","eks:DeleteFargateProfile","eks:AssociateIdentityProviderConfig","eks:DisassociateIdentityProviderConfig","eks:RegisterCluster","eks:DeregisterCluster","eks:TagResource","eks:UntagResource"],
      "Resource": "*"
    }
  ]
}
JSON
cat >"${TMPD}/compute_scale.json" <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ScalingLoadBalancingMetrics",
      "Effect": "Allow",
      "Action": ["autoscaling:Describe*","autoscaling:CreateAutoScalingGroup","autoscaling:UpdateAutoScalingGroup","autoscaling:DeleteAutoScalingGroup","autoscaling:CreateOrUpdateTags","autoscaling:DeleteTags","autoscaling:PutScheduledUpdateGroupAction","autoscaling:DeleteScheduledAction","autoscaling:PutScalingPolicy","autoscaling:DeletePolicy","autoscaling:PutLifecycleHook","autoscaling:DeleteLifecycleHook","autoscaling:PutNotificationConfiguration","autoscaling:DeleteNotificationConfiguration","autoscaling:AttachInstances","autoscaling:DetachInstances","autoscaling:SetDesiredCapacity","autoscaling:EnableMetricsCollection","autoscaling:DisableMetricsCollection","autoscaling:SuspendProcesses","autoscaling:ResumeProcesses","autoscaling:AttachLoadBalancers","autoscaling:DetachLoadBalancers","autoscaling:AttachLoadBalancerTargetGroups","autoscaling:DetachLoadBalancerTargetGroups","autoscaling:StartInstanceRefresh","application-autoscaling:Describe*","application-autoscaling:RegisterScalableTarget","application-autoscaling:DeregisterScalableTarget","application-autoscaling:PutScalingPolicy","application-autoscaling:DeleteScalingPolicy","application-autoscaling:PutScheduledAction","application-autoscaling:DeleteScheduledAction","application-autoscaling:TagResource","application-autoscaling:UntagResource","application-autoscaling:ListTagsForResource","elasticloadbalancing:Describe*","elasticloadbalancing:CreateLoadBalancer","elasticloadbalancing:DeleteLoadBalancer","elasticloadbalancing:ModifyLoadBalancerAttributes","elasticloadbalancing:SetSubnets","elasticloadbalancing:SetSecurityGroups","elasticloadbalancing:SetIpAddressType","elasticloadbalancing:CreateTargetGroup","elasticloadbalancing:DeleteTargetGroup","elasticloadbalancing:ModifyTargetGroup","elasticloadbalancing:ModifyTargetGroupAttributes","elasticloadbalancing:RegisterTargets","elasticloadbalancing:DeregisterTargets","elasticloadbalancing:CreateListener","elasticloadbalancing:DeleteListener","elasticloadbalancing:ModifyListener","elasticloadbalancing:CreateRule","elasticloadbalancing:DeleteRule","elasticloadbalancing:ModifyRule","elasticloadbalancing:SetRulePriorities","elasticloadbalancing:AddTags","elasticloadbalancing:RemoveTags","elasticloadbalancing:AddListenerCertificates","elasticloadbalancing:RemoveListenerCertificates","elasticloadbalancing:SetWebAcl","events:Describe*","events:List*","events:PutRule","events:DeleteRule","events:EnableRule","events:DisableRule","events:PutTargets","events:RemoveTargets","events:TagResource","events:UntagResource","cloudwatch:Describe*","cloudwatch:List*","cloudwatch:Get*","cloudwatch:PutMetricAlarm","cloudwatch:DeleteAlarms","cloudwatch:PutCompositeAlarm","cloudwatch:EnableAlarmActions","cloudwatch:DisableAlarmActions","cloudwatch:PutDashboard","cloudwatch:DeleteDashboards","cloudwatch:TagResource","cloudwatch:UntagResource","pricing:GetProducts","pricing:DescribeServices","pricing:GetAttributeValues","tag:GetResources","tag:GetTagKeys","tag:GetTagValues","tag:TagResources","tag:UntagResources","ram:GetResourceShares","ram:ListResources","ram:GetResourceShareAssociations","ram:ListResourceSharePermissions","ram:ListPrincipals","sts:GetCallerIdentity"],
      "Resource": "*"
    }
  ]
}
JSON
cat >"${TMPD}/data.json" <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DataSecretsMessagingRegistry",
      "Effect": "Allow",
      "Action": ["rds:Describe*","rds:List*","rds:CreateDBCluster","rds:DeleteDBCluster","rds:ModifyDBCluster","rds:StartDBCluster","rds:StopDBCluster","rds:CreateDBInstance","rds:DeleteDBInstance","rds:ModifyDBInstance","rds:CreateDBSubnetGroup","rds:DeleteDBSubnetGroup","rds:ModifyDBSubnetGroup","rds:CreateDBClusterParameterGroup","rds:DeleteDBClusterParameterGroup","rds:ModifyDBClusterParameterGroup","rds:ResetDBClusterParameterGroup","rds:CreateDBParameterGroup","rds:DeleteDBParameterGroup","rds:ModifyDBParameterGroup","rds:ResetDBParameterGroup","rds:AddRoleToDBCluster","rds:RemoveRoleFromDBCluster","rds:CreateDBClusterSnapshot","rds:DeleteDBClusterSnapshot","rds:RestoreDBClusterFromSnapshot","rds:ModifyDBClusterSnapshotAttribute","rds:CreateDBClusterEndpoint","rds:DeleteDBClusterEndpoint","rds:ModifyDBClusterEndpoint","rds:AddTagsToResource","rds:RemoveTagsFromResource","elasticache:Describe*","elasticache:List*","elasticache:CreateReplicationGroup","elasticache:DeleteReplicationGroup","elasticache:ModifyReplicationGroup","elasticache:ModifyReplicationGroupShardConfiguration","elasticache:CreateCacheCluster","elasticache:DeleteCacheCluster","elasticache:ModifyCacheCluster","elasticache:CreateServerlessCache","elasticache:DeleteServerlessCache","elasticache:ModifyServerlessCache","elasticache:CreateCacheSubnetGroup","elasticache:DeleteCacheSubnetGroup","elasticache:ModifyCacheSubnetGroup","elasticache:CreateCacheParameterGroup","elasticache:DeleteCacheParameterGroup","elasticache:ModifyCacheParameterGroup","elasticache:ResetCacheParameterGroup","elasticache:CreateUser","elasticache:DeleteUser","elasticache:ModifyUser","elasticache:CreateUserGroup","elasticache:DeleteUserGroup","elasticache:ModifyUserGroup","elasticache:CreateGlobalReplicationGroup","elasticache:DeleteGlobalReplicationGroup","elasticache:ModifyGlobalReplicationGroup","elasticache:CreateSnapshot","elasticache:DeleteSnapshot","elasticache:AddTagsToResource","elasticache:RemoveTagsFromResource","dynamodb:Describe*","dynamodb:List*","dynamodb:CreateTable","dynamodb:DeleteTable","dynamodb:UpdateTable","dynamodb:CreateGlobalTable","dynamodb:UpdateGlobalTable","dynamodb:UpdateGlobalTableSettings","dynamodb:UpdateTableReplicaAutoScaling","dynamodb:UpdateContinuousBackups","dynamodb:UpdateTimeToLive","dynamodb:PutResourcePolicy","dynamodb:DeleteResourcePolicy","dynamodb:GetResourcePolicy","dynamodb:TagResource","dynamodb:UntagResource","s3:Get*","s3:List*","s3:Put*","s3:CreateBucket","s3:DeleteBucket","s3:DeleteBucketPolicy","s3:PutObject","s3:DeleteObject","s3:DeleteObjectVersion","ecr:Describe*","ecr:Get*","ecr:List*","ecr:BatchGetImage","ecr:BatchGetRepositoryScanningConfiguration","ecr:CreateRepository","ecr:DeleteRepository","ecr:PutLifecyclePolicy","ecr:DeleteLifecyclePolicy","ecr:SetRepositoryPolicy","ecr:DeleteRepositoryPolicy","ecr:PutImageScanningConfiguration","ecr:PutImageTagMutability","ecr:PutRegistryScanningConfiguration","ecr:PutRegistryPolicy","ecr:DeleteRegistryPolicy","ecr:PutReplicationConfiguration","ecr:CreatePullThroughCacheRule","ecr:DeletePullThroughCacheRule","ecr:CreateRepositoryCreationTemplate","ecr:DeleteRepositoryCreationTemplate","ecr:UpdateRepositoryCreationTemplate","ecr:TagResource","ecr:UntagResource","ecr:GetAuthorizationToken","secretsmanager:Describe*","secretsmanager:List*","secretsmanager:GetSecretValue","secretsmanager:GetResourcePolicy","secretsmanager:GetRandomPassword","secretsmanager:CreateSecret","secretsmanager:DeleteSecret","secretsmanager:UpdateSecret","secretsmanager:PutSecretValue","secretsmanager:RestoreSecret","secretsmanager:RotateSecret","secretsmanager:CancelRotateSecret","secretsmanager:PutResourcePolicy","secretsmanager:DeleteResourcePolicy","secretsmanager:TagResource","secretsmanager:UntagResource","kms:Describe*","kms:Get*","kms:List*","kms:CreateKey","kms:ScheduleKeyDeletion","kms:CancelKeyDeletion","kms:EnableKey","kms:DisableKey","kms:PutKeyPolicy","kms:CreateAlias","kms:DeleteAlias","kms:UpdateAlias","kms:CreateGrant","kms:RetireGrant","kms:RevokeGrant","kms:EnableKeyRotation","kms:DisableKeyRotation","kms:ReplicateKey","kms:UpdatePrimaryRegion","kms:TagResource","kms:UntagResource","kms:Encrypt","kms:Decrypt","kms:GenerateDataKey","kms:GenerateDataKeyWithoutPlaintext","kms:ReEncryptFrom","kms:ReEncryptTo","sqs:Get*","sqs:List*","sqs:CreateQueue","sqs:DeleteQueue","sqs:SetQueueAttributes","sqs:TagQueue","sqs:UntagQueue","sqs:AddPermission","sqs:RemovePermission","sns:Get*","sns:List*","sns:CreateTopic","sns:DeleteTopic","sns:SetTopicAttributes","sns:Subscribe","sns:Unsubscribe","sns:ConfirmSubscription","sns:SetSubscriptionAttributes","sns:TagResource","sns:UntagResource","sns:AddPermission","sns:RemovePermission","ssm:Get*","ssm:Describe*","ssm:List*","ssm:PutParameter","ssm:DeleteParameter","ssm:DeleteParameters","ssm:LabelParameterVersion","ssm:CreateActivation","ssm:DeleteActivation","ssm:AddTagsToResource","ssm:RemoveTagsFromResource"],
      "Resource": "*"
    }
  ]
}
JSON
cat >"${TMPD}/edge.json" <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DnsCertsWafLogs",
      "Effect": "Allow",
      "Action": ["route53:Get*","route53:List*","route53:CreateHostedZone","route53:DeleteHostedZone","route53:UpdateHostedZoneComment","route53:ChangeResourceRecordSets","route53:ChangeTagsForResource","route53:AssociateVPCWithHostedZone","route53:DisassociateVPCFromHostedZone","route53:CreateQueryLoggingConfig","route53:DeleteQueryLoggingConfig","route53domains:ListDomains","acm:Describe*","acm:List*","acm:Get*","acm:RequestCertificate","acm:DeleteCertificate","acm:AddTagsToCertificate","acm:RemoveTagsFromCertificate","wafv2:Get*","wafv2:List*","wafv2:Describe*","wafv2:CheckCapacity","wafv2:CreateWebACL","wafv2:DeleteWebACL","wafv2:UpdateWebACL","wafv2:PutLoggingConfiguration","wafv2:DeleteLoggingConfiguration","wafv2:AssociateWebACL","wafv2:DisassociateWebACL","wafv2:TagResource","wafv2:UntagResource","logs:Describe*","logs:List*","logs:Get*","logs:CreateLogGroup","logs:DeleteLogGroup","logs:CreateLogStream","logs:DeleteLogStream","logs:PutRetentionPolicy","logs:DeleteRetentionPolicy","logs:PutResourcePolicy","logs:DeleteResourcePolicy","logs:AssociateKmsKey","logs:DisassociateKmsKey","logs:TagResource","logs:UntagResource","logs:TagLogGroup","logs:UntagLogGroup","logs:PutLogEvents","firehose:CreateDeliveryStream","firehose:DeleteDeliveryStream","firehose:UpdateDestination","firehose:DescribeDeliveryStream","firehose:ListDeliveryStreams","firehose:ListTagsForDeliveryStream","firehose:TagDeliveryStream","firehose:UntagDeliveryStream","firehose:StartDeliveryStreamEncryption","firehose:StopDeliveryStreamEncryption","cloudfront:Get*","cloudfront:List*","cloudfront:UpdateDistribution","cloudfront:TagResource","cloudfront:UntagResource","ecr-public:DescribeRegistries","ecr-public:DescribeRepositories","ecr-public:GetRepositoryPolicy","ecr-public:ListTagsForResource","ecr-public:CreateRepository","ecr-public:DeleteRepository","ecr-public:SetRepositoryPolicy","ecr-public:DeleteRepositoryPolicy","ecr-public:TagResource","ecr-public:UntagResource","ecr-public:GetAuthorizationToken","sts:GetServiceBearerToken"],
      "Resource": "*"
    }
  ]
}
JSON
cat >"${TMPD}/iam.json" <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "IamManageProvisionedPrincipals",
      "Effect": "Allow",
      "Action": ["iam:CreateRole","iam:DeleteRole","iam:GetRole","iam:UpdateRole","iam:TagRole","iam:UntagRole","iam:UpdateAssumeRolePolicy","iam:PutRolePolicy","iam:DeleteRolePolicy","iam:GetRolePolicy","iam:AttachRolePolicy","iam:DetachRolePolicy","iam:ListRolePolicies","iam:ListAttachedRolePolicies","iam:ListRoleTags","iam:CreatePolicy","iam:DeletePolicy","iam:GetPolicy","iam:TagPolicy","iam:UntagPolicy","iam:ListPolicyTags","iam:CreatePolicyVersion","iam:DeletePolicyVersion","iam:GetPolicyVersion","iam:ListPolicyVersions","iam:ListPolicies","iam:CreateInstanceProfile","iam:DeleteInstanceProfile","iam:GetInstanceProfile","iam:AddRoleToInstanceProfile","iam:RemoveRoleFromInstanceProfile","iam:TagInstanceProfile","iam:CreateOpenIDConnectProvider","iam:DeleteOpenIDConnectProvider","iam:GetOpenIDConnectProvider","iam:TagOpenIDConnectProvider","iam:UpdateOpenIDConnectProviderThumbprint","iam:AddClientIDToOpenIDConnectProvider","iam:CreateUser","iam:DeleteUser","iam:GetUser","iam:TagUser","iam:PutUserPolicy","iam:DeleteUserPolicy","iam:GetUserPolicy","iam:ListUserPolicies","iam:AttachUserPolicy","iam:DetachUserPolicy","iam:CreateAccessKey","iam:DeleteAccessKey","iam:ListAccessKeys","iam:ListInstanceProfilesForRole","iam:ListInstanceProfiles","iam:ListInstanceProfileTags","iam:ListOpenIDConnectProviders","iam:ListRoles"],
      "Resource": "*"
    },
    {
      "Sid": "ConnectorSelfCheck",
      "Effect": "Allow",
      "Action": ["iam:SimulatePrincipalPolicy"],
      "Resource": "*"
    },
    {
      "Sid": "PassRoleToProvisionedServices",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "*",
      "Condition": {"StringEquals":{"iam:PassedToService":["eks.amazonaws.com","ec2.amazonaws.com","rds.amazonaws.com","monitoring.rds.amazonaws.com","elasticache.amazonaws.com","firehose.amazonaws.com","application-autoscaling.amazonaws.com"]}}
    },
    {
      "Sid": "CreateServiceLinkedRolesForProvisionedServices",
      "Effect": "Allow",
      "Action": "iam:CreateServiceLinkedRole",
      "Resource": "*",
      "Condition": {"StringEquals":{"iam:AWSServiceName":["eks.amazonaws.com","eks-nodegroup.amazonaws.com","spot.amazonaws.com","elasticache.amazonaws.com","rds.amazonaws.com","elasticloadbalancing.amazonaws.com","autoscaling.amazonaws.com"]}}
    },
    {
      "Sid": "DenyAttachAdminGradePolicies",
      "Effect": "Deny",
      "Action": ["iam:AttachRolePolicy","iam:AttachUserPolicy","iam:PutRolePolicy","iam:PutUserPolicy"],
      "Resource": "*",
      "Condition": {"ArnEquals":{"iam:PolicyARN":["arn:aws:iam::aws:policy/AdministratorAccess","arn:aws:iam::aws:policy/IAMFullAccess","arn:aws:iam::aws:policy/PowerUserAccess"]}}
    },
    {
      "Sid": "DenyOrgAccountAndBilling",
      "Effect": "Deny",
      "Action": ["organizations:*","account:*","iam:CreateAccountAlias","iam:DeleteAccountAlias","aws-portal:*","billing:*","payments:*","budgets:*","ce:*","cur:*","purchase-orders:*"],
      "Resource": "*"
    }
  ]
}
JSON
# <<< generated:aws-permissions

# Re-running this script UPGRADES an existing connection: each policy that already exists gets a new
# default version with the current document (a managed policy keeps at most five versions, so the
# oldest non-default one is dropped first). It used to skip a policy that existed, which left a role
# made by an older script without the actions added since — and a deploy failing 40 minutes in.
ui_step "Least-privilege policies (permission set v${CONNECTOR_PERMISSIONS_VERSION})"
for entry in ${CONNECTOR_POLICIES}; do
  key="${entry%%:*}"
  suffix="${entry#*:}"
  policy_name="${ROLE_NAME}-${suffix}"
  policy_arn="arn:aws:iam::${ACCOUNT_ID}:policy/${policy_name}"
  ui_run "${policy_name}" upsert_policy "${key}" "${policy_name}" "${policy_arn}"
done

# The version this role now carries; the console reads it before every plan and deploy.
ui_run "Version tag ${CONNECTOR_VERSION_TAG_KEY}=${CONNECTOR_PERMISSIONS_VERSION}" aws iam tag-role --role-name "${ROLE_NAME}" \
  --tags "Key=${CONNECTOR_VERSION_TAG_KEY},Value=${CONNECTOR_PERMISSIONS_VERSION}"

ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME}"

ui_pair_send "${ISSUER_URL}" "${SUBJECT#alethia:connector:org:}" "$(printf '"cloud":"aws","roleArn":%s' "$(ui_json_str "${ROLE_ARN}")")"

ui_done "AWS is ready for Alethia"
echo "Copy this value into the Alethia dashboard:"
echo ""
echo "  IAM Role ARN: ${ROLE_ARN}"
echo ""
if [ "${UI_PAIRED:-0}" = 1 ]; then
  printf '%sNext:%s the Alethia connect sheet has the role ARN. Check the account it names, then Connect.\n' "${C_BOLD}" "${C_RESET}"
else
  printf '%sNext:%s paste the role ARN (or this whole output) into the Alethia connect sheet, then Connect.\n' "${C_BOLD}" "${C_RESET}"
fi
printf 'Nothing secret was created: a role ARN is a public id.\n'
echo ""
echo "--- START CONFIG (machine-readable, parsed by the Alethia CLI) ---"
echo "role_arn=${ROLE_ARN}"
echo "--- END CONFIG ---"
}

main "$@"
