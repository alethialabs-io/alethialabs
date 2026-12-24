#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Keyless Alibaba Cloud connector setup — account-free (AssumeRoleWithOIDC).
#
#   curl -fsSL https://get.alethialabs.io/alibaba | bash -s -- --org <organization-id>
#
# (The Alethia connect sheet shows that line with your id filled in. The long form still works:
# ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<id> bash alethia-alibaba-setup.sh [issuer-url].
# Run with --help for every option.)
#
# Alethia's control plane is its own OIDC issuer. This script registers, in YOUR Alibaba
# account, a RAM OIDC provider that trusts that issuer + a RAM role that trusts the provider. It also
# does the one-time account set-up ACK needs before any cluster: it activates Container Service for
# Kubernetes (free; ACK bills per cluster) and creates ACK's default service roles that are missing.
# Alethia assumes the role by presenting a short-lived minted assertion — no Alibaba account
# on Alethia's side, no AccessKey, nothing stored but the role ARN you paste back. Parity with
# infra/connector/alibaba/main.tf (the aliyun-CLI equivalent of that Terraform module).
#
# Run in the Alibaba Cloud Shell (https://shell.alibabacloud.com) — the aliyun CLI + openssl are
# preinstalled and already authenticated — or locally with `aliyun` configured.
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
Connect an Alibaba Cloud account to Alethia (keyless: a RAM role trusts Alethia's OIDC issuer; no AccessKey).

  curl -fsSL https://get.alethialabs.io/alibaba | bash -s -- --org <organization-id> [options]

Options:
  --org <id>         Your Alethia organization id (the connect sheet fills it in).
  --issuer <url>     A self-hosted Alethia's OIDC issuer (default https://alethialabs.io/api/oidc).
  --pair <code>      The one-time code the connect sheet adds: the values go back to the sheet.
  --account <id>     The account the connect sheet names: the setup stops in any other account.
  --no-color         Plain output (so does NO_COLOR=1, or a pipe).
  -h, --help         This text.

It also activates Container Service for Kubernetes (ACK) in the account and creates ACK's default
service roles, which ACK needs before its first cluster. Activating ACK is free; ACK bills per cluster.

Run it in Alibaba Cloud Shell (https://shell.alibabacloud.com) or anywhere the aliyun CLI is configured, as the
account owner or a RAM user with AdministratorAccess (activating ACK needs one of those).
An account on the China site (aliyun.com) uses https://shell.aliyun.com and https://cs.console.aliyun.com.
USAGE
}

# Alibaba pins the issuer's TLS cert-chain SHA1 fingerprints on the OIDC provider. We register the
# CA certs (the intermediate + root — every cert in the presented chain EXCEPT the leaf), NOT the leaf:
# alethialabs.io is fronted by a Cloudflare tunnel whose LEAF cert rotates frequently, so a leaf-pinned
# provider would silently stop validating after a rotation, whereas the issuing CA is stable for months/
# years. If the chain has only one cert (no intermediate presented), fall back to pinning it. When the CA
# itself eventually rotates, the fix is to RE-RUN this script (idempotent — it UpdateOIDCProviders the
# fingerprints); the keyless console cannot refresh them itself (it has no standing Alibaba credential).
# Sets FINGERPRINTS (comma-separated).
read_issuer_fingerprints() {
  echo | openssl s_client -servername "${ISSUER_HOST}" -connect "${ISSUER_HOST}:443" -showcerts 2>/dev/null >"${TMPD}/chain.txt"
  awk -v d="${TMPD}" '/-----BEGIN CERTIFICATE-----/{n++} n{print >(d"/cert"n".pem")}' "${TMPD}/chain.txt"
  # Count the certs in the presented chain (cert1 = leaf, cert2..N = intermediate/root CAs).
  local cert_count cert fp
  cert_count=$(ls "${TMPD}"/cert*.pem 2>/dev/null | wc -l | tr -d ' ')
  FINGERPRINTS=""
  for cert in "${TMPD}"/cert*.pem; do
    [ -f "${cert}" ] || continue
    # Skip the leaf (cert1) when the chain also presents CA certs — pin only the stable CA(s).
    if [ "${cert_count}" -gt 1 ] && [ "${cert}" = "${TMPD}/cert1.pem" ]; then
      continue
    fi
    fp=$(openssl x509 -in "${cert}" -noout -fingerprint -sha1 2>/dev/null | sed 's/.*=//; s/://g' | tr '[:upper:]' '[:lower:]')
    [ -n "${fp}" ] && FINGERPRINTS="${FINGERPRINTS:+${FINGERPRINTS},}${fp}"
  done
  if [ -z "${FINGERPRINTS}" ]; then
    echo "Could not read the issuer TLS fingerprints from ${ISSUER_HOST}." >&2
    return 1
  fi
}

# Creates the RAM OIDC provider, or updates its audience and adds any missing fingerprint on a re-run.
# Sets PROVIDER_OUTCOME.
ensure_oidc_provider() {
  if aliyun ims GetOIDCProvider --OIDCProviderName "${OIDC_PROVIDER_NAME}" >/dev/null 2>&1; then
    # UpdateOIDCProvider takes no fingerprints (only ClientIds, IssuanceLimitTime, NewDescription,
    # CustomConditionClaims); passing --Fingerprints made every re-run fail. Fingerprints are added one
    # at a time with AddFingerprintToOIDCProvider, skipping any the provider already holds.
    PROVIDER_OUTCOME="already there; audience and fingerprints updated"
    aliyun ims UpdateOIDCProvider --OIDCProviderName "${OIDC_PROVIDER_NAME}" --ClientIds "${AUDIENCE}" >/dev/null || return $?
    # A 40-hex SHA-1 fingerprint cannot collide with anything else in the provider's JSON.
    local existing_fps fp
    existing_fps=$(aliyun ims GetOIDCProvider --OIDCProviderName "${OIDC_PROVIDER_NAME}") || return $?
    for fp in $(printf '%s' "${FINGERPRINTS}" | tr ',' ' '); do
      case "${existing_fps}" in
        *"${fp}"*) ;;
        *) aliyun ims AddFingerprintToOIDCProvider --OIDCProviderName "${OIDC_PROVIDER_NAME}" --Fingerprint "${fp}" >/dev/null || return $? ;;
      esac
    done
  else
    PROVIDER_OUTCOME="created"
    aliyun ims CreateOIDCProvider \
      --OIDCProviderName "${OIDC_PROVIDER_NAME}" \
      --IssuerUrl "${ISSUER_URL}" \
      --ClientIds "${AUDIENCE}" \
      --Fingerprints "${FINGERPRINTS}" \
      --Description "Trust the Alethia control-plane OIDC issuer for keyless AssumeRoleWithOIDC." >/dev/null || return $?
  fi
}

# Creates the role, or rewrites its trust policy on a re-run. Sets ROLE_OUTCOME.
ensure_role() {
  if aliyun ram GetRole --RoleName "${ROLE_NAME}" >/dev/null 2>&1; then
    ROLE_OUTCOME="trust policy updated"
    aliyun ram UpdateRole --RoleName "${ROLE_NAME}" --NewAssumeRolePolicyDocument "${TRUST_DOC}" >/dev/null || return $?
  else
    ROLE_OUTCOME="created"
    aliyun ram CreateRole \
      --RoleName "${ROLE_NAME}" \
      --AssumeRolePolicyDocument "${TRUST_DOC}" \
      --Description "${ROLE_DESCRIPTION}" >/dev/null || return $?
  fi
}

# Upserts one custom policy (create if absent, else roll a new default version) and attaches it.
upsert_policy_quietly() {
  local name="$1" doc="$2" description="$3"
  if aliyun ram GetPolicy --PolicyType Custom --PolicyName "${name}" >/dev/null 2>&1; then
    # A new default version; RotateExistingVersions drops the oldest when RAM's five-version cap is hit.
    aliyun ram CreatePolicyVersion --PolicyName "${name}" --PolicyDocument "${doc}" \
      --SetAsDefault true --RotateExistingVersions true >/dev/null || return $?
  else
    aliyun ram CreatePolicy --PolicyName "${name}" --PolicyDocument "${doc}" \
      --Description "${description}" >/dev/null || return $?
  fi
  aliyun ram AttachPolicyToRole --PolicyType Custom --PolicyName "${name}" --RoleName "${ROLE_NAME}" >/dev/null 2>&1 || true
}

# One custom policy, behind a spinner: `upsert_policy <name> <document> <description>`.
upsert_policy() {
  UI_HINT="Could not update $1 to the current permission set. Managing RAM policies needs AliyunRAMFullAccess."
  ui_run "$1" upsert_policy_quietly "$1" "$2" "$3"
}

# Activates Container Service for Kubernetes (ACK) for the account: OpenAckService, type propayasgo
# (ACK managed, dedicated, Serverless and registered clusters). ACK refuses every CreateCluster with
# ErrorNotEnabled ("please enable cskpro container service") until this has been done once. Activating
# is free and cannot be undone; ACK bills per cluster, never for being on. ORDER.OPEND is ACK's answer
# for an account where it is already on (the alicloud provider's alicloud_ack_service reads it the
# same way). Sets ACK_OUTCOME.
ensure_ack_service() {
  local out rc=0
  out=$(aliyun cs POST /service/open --type "${ACK_SERVICE_TYPE}" 2>&1) || rc=$?
  if [ "${rc}" -eq 0 ]; then
    ACK_OUTCOME="activated"
    return 0
  fi
  case "${out}" in
    *ORDER.OPEND*) ACK_OUTCOME="already on"; return 0 ;;
  esac
  printf '%s\n' "${out}"
  return "${rc}"
}

# The trust policy of an ACK default service role: the named Alibaba service may assume it.
ack_role_trust() {
  printf '{"Statement":[{"Action":"sts:AssumeRole","Effect":"Allow","Principal":{"Service":["%s"]}}],"Version":"1"}' "$1"
}

# Creates one ACK default service role if it is missing, and attaches its System policy
# (<name>Policy) either way. A role that is already there is never rewritten: the ACK console's own
# authorization made it the same way. Sets ACK_ROLE_OUTCOME (created / attached its policy / there).
ensure_ack_role() {
  local name="$1" service="$2" out rc=0
  ACK_ROLE_OUTCOME="there"
  if ! aliyun ram GetRole --RoleName "${name}" >/dev/null 2>&1; then
    out=$(aliyun ram CreateRole --RoleName "${name}" --AssumeRolePolicyDocument "$(ack_role_trust "${service}")" \
      --Description "ACK default service role, created by the Alethia connector setup." 2>&1) || rc=$?
    case "${rc}:${out}" in
      0:*) ACK_ROLE_OUTCOME="created" ;;
      *EntityAlreadyExists*) rc=0 ;;
      *) printf '%s\n' "${out}"; return "${rc}" ;;
    esac
  fi
  out=$(aliyun ram AttachPolicyToRole --PolicyType System --PolicyName "${name}Policy" --RoleName "${name}" 2>&1) || rc=$?
  if [ "${rc}" -eq 0 ]; then
    if [ "${ACK_ROLE_OUTCOME}" = there ]; then ACK_ROLE_OUTCOME="there; attached its policy"; fi
    return 0
  fi
  case "${out}" in
    *EntityAlreadyExists*) return 0 ;;
  esac
  printf '%s\n' "${out}"
  return "${rc}"
}

# Every ACK default service role, behind one spinner each. Counts what it did in ACK_ROLES_CREATED.
ensure_ack_roles() {
  local entry name service
  ACK_ROLES_CREATED=0
  for entry in ${ACK_SERVICE_ROLES}; do
    name="${entry%%:*}"
    service="${entry#*:}"
    ACK_ROLE_OUTCOME=""
    UI_HINT="Creating ACK's service roles needs AliyunRAMFullAccess (or the account owner). The ACK console's authorization prompt (https://cs.console.alibabacloud.com) creates the same roles."
    ui_run "${name}" ensure_ack_role "${name}" "${service}" || return $?
    if [ "${ACK_ROLE_OUTCOME}" = created ]; then ACK_ROLES_CREATED=$((ACK_ROLES_CREATED + 1)); fi
  done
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

# The Alethia control-plane OIDC issuer the role trusts. Defaults to the hosted issuer; a
# self-hosted console passes its own (--issuer, ALETHIA_ISSUER_URL env or arg 1). MUST match
# issuerUrl() (lib/oidc/issuer.ts).
ISSUER_URL="${ALETHIA_ISSUER_URL:-${1:-https://alethialabs.io/api/oidc}}"
# The audience the Alethia issuer mints for Alibaba — MUST match the Alibaba session audience
# (session/alibaba.ts).
AUDIENCE="sts.aliyuncs.com"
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
if [ -n "${EXPECTED_ACCOUNT:-}" ] && [[ ! "${EXPECTED_ACCOUNT}" =~ ^[0-9]{1,20}$ ]]; then
  ui_die "An Alibaba Cloud account id is digits only." "Copy the setup command from the connect sheet again."
fi
OIDC_PROVIDER_NAME="alethia"
ROLE_NAME="AlethiaProvisioner"
SLR_POLICY_NAME="${ROLE_NAME}-ServiceLinkedRoles"

# Enumerated least-privilege CUSTOM policies (no service:*). The set is VERSIONED:
# infra/connector/alibaba/permissions.json is the one source, written into this script and main.tf
# alike, and the version is stamped in the role's description so Alethia can tell a connection made by
# an older script and refuse a plan up front. Re-running this script upgrades an existing connection.
# >>> generated:alibaba-policies — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
CONNECTOR_PERMISSIONS_VERSION="1"
CONNECTOR_VERSION_MARKER="alethia:connector-version"
ROLE_DESCRIPTION="Role Alethia assumes via AssumeRoleWithOIDC to provision infrastructure. Keyless — no stored credentials. (alethia:connector-version=1)"
POLICY_COMPUTECLUSTER='{"Version":"1","Statement":[{"Effect":"Allow","Action":["cs:CreateCluster","cs:DeleteCluster","cs:ModifyCluster","cs:ModifyClusterConfiguration","cs:UpgradeCluster","cs:MigrateCluster","cs:CreateClusterNodePool","cs:ModifyClusterNodePool","cs:DeleteClusterNodePool","cs:ScaleClusterNodePool","cs:RepairClusterNodePool","cs:AttachInstances","cs:GrantPermissions","cs:TagResources","cs:UntagResources","cs:Describe*","cs:Get*","cs:List*","cs:CheckControlPlaneLogEnable","ecs:RunInstances","ecs:CreateInstance","ecs:DeleteInstance","ecs:DeleteInstances","ecs:StartInstance","ecs:StopInstance","ecs:StopInstances","ecs:ModifyInstanceAttribute","ecs:ModifyInstanceSpec","ecs:ReplaceSystemDisk","ecs:CreateSecurityGroup","ecs:DeleteSecurityGroup","ecs:AuthorizeSecurityGroup","ecs:AuthorizeSecurityGroupEgress","ecs:RevokeSecurityGroup","ecs:RevokeSecurityGroupEgress","ecs:ModifySecurityGroupPolicy","ecs:CreateDisk","ecs:DeleteDisk","ecs:AttachDisk","ecs:DetachDisk","ecs:ResizeDisk","ecs:CreateNetworkInterface","ecs:DeleteNetworkInterface","ecs:AttachNetworkInterface","ecs:DetachNetworkInterface","ecs:CreateKeyPair","ecs:ImportKeyPair","ecs:DeleteKeyPairs","ecs:AttachKeyPair","ecs:CreateLaunchTemplate","ecs:CreateLaunchTemplateVersion","ecs:DeleteLaunchTemplate","ecs:TagResources","ecs:UntagResources","ecs:Describe*","ecs:List*","slb:CreateLoadBalancer","slb:DeleteLoadBalancer","slb:ModifyLoadBalancerInstanceSpec","slb:ModifyLoadBalancerInternetSpec","slb:SetLoadBalancerName","slb:CreateLoadBalancerTCPListener","slb:CreateLoadBalancerUDPListener","slb:CreateLoadBalancerHTTPListener","slb:CreateLoadBalancerHTTPSListener","slb:DeleteLoadBalancerListener","slb:StartLoadBalancerListener","slb:StopLoadBalancerListener","slb:SetLoadBalancerTCPListenerAttribute","slb:AddBackendServers","slb:RemoveBackendServers","slb:SetBackendServers","slb:AddVServerGroupBackendServers","slb:CreateVServerGroup","slb:DeleteVServerGroup","slb:ModifyVServerGroupBackendServers","slb:TagResources","slb:UntagResources","slb:Describe*","slb:List*"],"Resource":"*"}]}'
POLICY_NETWORK='{"Version":"1","Statement":[{"Effect":"Allow","Action":["vpc:CreateVpc","vpc:DeleteVpc","vpc:ModifyVpcAttribute","vpc:CreateVSwitch","vpc:DeleteVSwitch","vpc:ModifyVSwitchAttribute","vpc:CreateNatGateway","vpc:DeleteNatGateway","vpc:ModifyNatGatewayAttribute","vpc:CreateSnatEntry","vpc:DeleteSnatEntry","vpc:ModifySnatEntry","vpc:CreateRouteEntry","vpc:DeleteRouteEntry","vpc:AssociateRouteTable","vpc:TagResources","vpc:UnTagResources","vpc:Describe*","vpc:List*","vpc:Get*","vpc:AllocateEipAddress","vpc:ReleaseEipAddress","vpc:AssociateEipAddress","vpc:UnassociateEipAddress","vpc:ModifyEipAddressAttribute","vpc:DescribeEipAddresses","eip:AllocateEipAddress","eip:ReleaseEipAddress","eip:AssociateEipAddress","eip:UnassociateEipAddress","eip:ModifyEipAddressAttribute","eip:TagResources","eip:UnTagResources","eip:DescribeEipAddresses","eip:Describe*","eip:List*"],"Resource":"*"}]}'
POLICY_DATA='{"Version":"1","Statement":[{"Effect":"Allow","Action":["rds:CreateDBInstance","rds:DeleteDBInstance","rds:ModifyDBInstanceSpec","rds:ModifyDBInstanceConnectionString","rds:AllocateInstancePublicConnection","rds:ModifySecurityIps","rds:CreateDatabase","rds:DeleteDatabase","rds:CreateAccount","rds:DeleteAccount","rds:ResetAccountPassword","rds:ModifyAccountDescription","rds:GrantAccountPrivilege","rds:RevokeAccountPrivilege","rds:ModifyBackupPolicy","rds:ModifyDBInstanceMaintainTime","rds:TagResources","rds:UntagResources","rds:Describe*","rds:List*","kvstore:CreateInstance","kvstore:DeleteInstance","kvstore:ModifyInstanceSpec","kvstore:ModifyInstanceAttribute","kvstore:ModifyInstanceMaintainTime","kvstore:ModifySecurityIps","kvstore:ModifyInstanceConnection","kvstore:AllocateInstancePublicConnection","kvstore:ResetAccountPassword","kvstore:TagResources","kvstore:UntagResources","kvstore:Describe*","kvstore:List*","oss:PutBucket","oss:PutBucketAcl","oss:PutBucketVersioning","oss:PutBucketTagging","oss:PutBucketLogging","oss:PutBucketEncryption","oss:DeleteBucket","oss:DeleteBucketTagging","oss:GetBucketInfo","oss:GetBucketAcl","oss:GetBucketVersioning","oss:GetBucketTagging","oss:GetBucketLocation","oss:GetBucketStat","oss:ListBuckets","oss:GetObject","oss:PutObject","oss:DeleteObject","oss:ListObjects","oss:AbortMultipartUpload","ots:CreateInstance","ots:DeleteInstance","ots:UpdateInstance","ots:GetInstance","ots:ListInstance","ots:InsertInstanceTag","ots:DeleteInstanceTag","ots:CreateTable","ots:DeleteTable","ots:UpdateTable","ots:DescribeTable","ots:ListTable","ots:Get*","ots:List*","ots:Describe*","kms:CreateSecret","kms:UpdateSecret","kms:PutSecretValue","kms:GetSecretValue","kms:UpdateSecretVersionStage","kms:DeleteSecret","kms:RestoreSecret","kms:TagResource","kms:UntagResource","kms:DescribeSecret","kms:ListSecrets","kms:ListSecretVersionIds","kms:Describe*","kms:List*","kms:Get*","kms:CreateKey","kms:ScheduleKeyDeletion","kms:CancelKeyDeletion","kms:EnableKey","kms:DisableKey","kms:UpdateKeyDescription","kms:UpdateRotationPolicy","kms:SetKeyPolicy"],"Resource":"*"}]}'
POLICY_EDGEREG='{"Version":"1","Statement":[{"Effect":"Allow","Action":["cr:CreateInstance","cr:GetInstance","cr:GetInstanceEndpoint","cr:ListInstance","cr:ListInstanceEndpoint","cr:CreateNamespace","cr:UpdateNamespace","cr:DeleteNamespace","cr:GetNamespace","cr:ListNamespace","cr:CreateInstanceVpcEndpointLinkedVpc","cr:TagResources","cr:UntagResources","cr:Get*","cr:List*","alidns:AddDomain","alidns:DeleteDomain","alidns:ChangeDomainGroup","alidns:UpdateDomainRemark","alidns:AddDomainRecord","alidns:UpdateDomainRecord","alidns:DeleteDomainRecord","alidns:SetDomainRecordStatus","alidns:TagResources","alidns:UntagResources","alidns:Describe*","alidns:List*","alidns:Get*","mns:CreateQueue","mns:DeleteQueue","mns:SetQueueAttributes","mns:GetQueueAttributes","mns:ListQueue","mns:CreateTopic","mns:DeleteTopic","mns:SetTopicAttributes","mns:GetTopicAttributes","mns:ListTopic","mns:TagResources","mns:UntagResources","mns:Get*","mns:List*"],"Resource":"*"}]}'
SLR_DOC='{"Version":"1","Statement":[{"Effect":"Allow","Action":["ram:CreateServiceLinkedRole","ram:DeleteServiceLinkedRole","ram:GetServiceLinkedRoleDeletionStatus"],"Resource":"*"},{"Effect":"Allow","Action":["ram:GetRole","ram:ListPoliciesForRole","ram:GetPolicy"],"Resource":"*"}]}'
# <<< generated:alibaba-policies
# The account set-up ACK needs before its first cluster (not a permission of the role; see
# ackAccountSetup in permissions.json).
# >>> generated:alibaba-ack-roles — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
ACK_SERVICE_TYPE="propayasgo"
ACK_SERVICE_ROLES="AliyunCSDefaultRole:cs.aliyuncs.com AliyunCSManagedKubernetesRole:cs.aliyuncs.com AliyunCSServerlessKubernetesRole:cs.aliyuncs.com AliyunCSManagedNetworkRole:cs.aliyuncs.com AliyunCSManagedCsiRole:cs.aliyuncs.com AliyunCSManagedCsiPluginRole:cs.aliyuncs.com AliyunCSManagedCsiProvisionerRole:cs.aliyuncs.com AliyunCSKubernetesAuditRole:cs.aliyuncs.com AliyunCSManagedCmsRole:cs.aliyuncs.com AliyunCSManagedLogRole:cs.aliyuncs.com AliyunCSManagedArmsRole:cs.aliyuncs.com AliyunCISDefaultRole:cs.aliyuncs.com AliyunCSManagedSecurityRole:cs.aliyuncs.com AliyunCSManagedAutoScalerRole:cs.aliyuncs.com AliyunOOSLifecycleHook4CSRole:oos.aliyuncs.com"
# <<< generated:alibaba-ack-roles

for bin in aliyun openssl; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    ui_die "'$bin' is required here." "Both are preinstalled in Alibaba Cloud Shell (https://shell.alibabacloud.com)."
  fi
done
UI_HINT_DEFAULT="Check that the aliyun CLI is signed in to the account you meant, with AliyunRAMFullAccess (or the account owner)."
UI_TOTAL=6
TMPD="${UI_TMP}/work"
mkdir -p "${TMPD}"

ui_header "Connect Alibaba Cloud" "Keyless: a RAM role in your account trusts Alethia's issuer. No AccessKey is created or stored."
ui_kv "Issuer" "${ISSUER_URL}"
ui_kv "Organization" "${SUBJECT#alethia:connector:org:}"

ui_step "Your Alibaba Cloud account"
UI_HINT="Configure the CLI first: in Cloud Shell this is automatic; locally run 'aliyun configure'."
ui_capture CALLER aliyun sts GetCallerIdentity
ACCOUNT_ID=$(printf '%s' "${CALLER}" | grep -o '"AccountId"[^,]*' | grep -o '[0-9]\+' || true)
if [ -z "${ACCOUNT_ID}" ]; then
  ui_die "Could not read your account id (is the aliyun CLI configured?)."
fi
ui_ok "Account ID: ${ACCOUNT_ID}"
ui_expect_account "${ACCOUNT_ID}"

ui_step "The issuer's CA fingerprints"
ISSUER_HOST=$(printf '%s' "${ISSUER_URL}" | sed -E 's#^https://([^/:]+).*#\1#')
FINGERPRINTS=""
UI_HINT="This shell must reach ${ISSUER_HOST}:443. Behind a proxy, run it in Alibaba Cloud Shell instead."
ui_run "Certificate chain of ${ISSUER_HOST}" read_issuer_fingerprints
ui_detail "CA fingerprints: ${FINGERPRINTS}"

ui_step "RAM OIDC provider '${OIDC_PROVIDER_NAME}'"
PROVIDER_OUTCOME=""
ui_run "Provider for ${ISSUER_URL}" ensure_oidc_provider
ui_detail "${PROVIDER_OUTCOME}"
OIDC_PROVIDER_ARN="acs:ram::${ACCOUNT_ID}:oidc-provider/${OIDC_PROVIDER_NAME}"

ui_step "RAM role '${ROLE_NAME}'"
# Trust only Alethia's OIDC provider, and only YOUR organization's connector subject + the audience
# the console mints — a wrong sub/aud is rejected. Parity with main.tf's assume_role_policy_document.
TRUST_DOC=$(cat <<JSON
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Principal": { "Federated": ["${OIDC_PROVIDER_ARN}"] },
      "Condition": {
        "StringEquals": {
          "oidc:iss": "${ISSUER_URL}",
          "oidc:aud": "${AUDIENCE}",
          "oidc:sub": "${SUBJECT}"
        }
      }
    }
  ]
}
JSON
)
ROLE_OUTCOME=""
ui_run "Trust policy (this organization's subject only)" ensure_role
ui_detail "${ROLE_OUTCOME}"

ui_step "Least-privilege custom policies (permission set v${CONNECTOR_PERMISSIONS_VERSION})"
# Upsert each custom policy (create if absent, else roll a new default version) then attach it. These
# replace the per-service System *FullAccess policies with enumerated action sets.
# The service-linked-role policy grants ONLY ram:CreateServiceLinkedRole (+ delete for teardown) — NOT
# AliyunRAMFullAccess — plus the reads of this role's own policies the connector preflight needs. It
# used to be created once and never updated, so a re-run could not change it.
# >>> generated:alibaba-upserts — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
upsert_policy "${ROLE_NAME}-ComputeCluster"   "${POLICY_COMPUTECLUSTER}" "Enumerated least-priv (no service:*) for the services Alethia provisions."
upsert_policy "${ROLE_NAME}-Network"          "${POLICY_NETWORK}" "Enumerated least-priv (no service:*) for the services Alethia provisions."
upsert_policy "${ROLE_NAME}-Data"             "${POLICY_DATA}" "Enumerated least-priv (no service:*) for the services Alethia provisions."
upsert_policy "${ROLE_NAME}-EdgeReg"          "${POLICY_EDGEREG}" "Enumerated least-priv (no service:*) for the services Alethia provisions."
upsert_policy "${SLR_POLICY_NAME}" "${SLR_DOC}" "Narrow: service-linked-role creation for ACK/NAT, plus reading the description and policies of this role for the connector preflight. No policy-attach escalation."
# <<< generated:alibaba-upserts

# Stamp the permission set this run granted; the console reads it before every plan and deploy.
ui_run "Version stamp ${CONNECTOR_VERSION_MARKER}=${CONNECTOR_PERMISSIONS_VERSION}" aliyun ram UpdateRole --RoleName "${ROLE_NAME}" --NewDescription "${ROLE_DESCRIPTION}"

ui_step "Container Service for Kubernetes (ACK) in this account"
# Done here, as the person running the setup, so the role Alethia assumes never needs cs:OpenAckService
# or ram:CreateRole. A fresh account otherwise fails its first deploy at CreateCluster, after the network
# was already built. Neither step costs anything; a cluster is what ACK bills.
ACK_OUTCOME=""
ACK_READY=1
UI_HINT="Activating ACK needs the account owner or a RAM user with AdministratorAccess. Or activate it once at https://cs.console.alibabacloud.com, then run this again."
if ui_run "Activate ACK (${ACK_SERVICE_TYPE}; free, billed per cluster only)" ensure_ack_service; then
  ui_detail "${ACK_OUTCOME}"
else
  ACK_READY=0
fi
if ensure_ack_roles; then
  ui_detail "ACK service roles: ${ACK_ROLES_CREATED} created, the rest already there"
else
  ACK_READY=0
fi
if [ "${ACK_READY}" != 1 ]; then
  ui_warn "ACK is not ready in this account yet, so Alethia cannot create a cluster here." \
    "The connection itself works. Fix the cause above and run this command again, or open" \
    "https://cs.console.alibabacloud.com once as the account owner and accept its activation and authorization prompts."
fi

ROLE_ARN="acs:ram::${ACCOUNT_ID}:role/${ROLE_NAME}"

ui_pair_send "${ISSUER_URL}" "${SUBJECT#alethia:connector:org:}" "$(printf '"cloud":"alibaba","roleArn":%s' "$(ui_json_str "${ROLE_ARN}")")"

if [ "${ACK_READY}" = 1 ]; then
  ui_done "Alibaba Cloud is ready for Alethia"
else
  ui_done "Alibaba Cloud is connected; ACK still needs the step above before a cluster"
fi
echo "Copy this value into the Alethia dashboard:"
echo ""
echo "  RAM Role ARN: ${ROLE_ARN}"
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
echo "oidc_provider_arn=${OIDC_PROVIDER_ARN}"
echo "--- END CONFIG ---"
}

main "$@"
