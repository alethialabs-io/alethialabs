#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Keyless GCP connector setup — DIRECT OIDC federation from the Alethia issuer.
#
#   curl -fsSL https://get.alethialabs.io/gcp | bash -s -- <project-id> --org <organization-id>
#
# (The Alethia connect sheet shows that line with your ids filled in. The long form still works:
# ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<id> bash alethia-gcp-setup.sh <project-id> [issuer-url].
# Run with --help for every option.)
#
# Creates a Workload Identity Pool with an OIDC provider that trusts Alethia's control-plane
# issuer directly (no AWS hop), pinned to YOUR organization's connector subject + the audience the
# console mints, binds a provisioner service account, and prints an external_account credential config.
# Alethia authenticates by presenting a short-lived minted JWT it writes to a token file that
# google-auth re-reads — no service-account key, no static credential.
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

# The usage text, for --help and a missing project id.
usage() {
  cat <<'USAGE'
Connect a Google Cloud project to Alethia (keyless: Workload Identity Federation; no service-account key).

  curl -fsSL https://get.alethialabs.io/gcp | bash -s -- <project-id> --org <organization-id> [options]

Options:
  --org <id>         Your Alethia organization id (the connect sheet fills it in).
  --issuer <url>     A self-hosted Alethia's OIDC issuer (default https://alethialabs.io/api/oidc).
  --pair <code>      The one-time code the connect sheet adds: the values go back to the sheet.
  --no-color         Plain output (so does NO_COLOR=1, or a pipe).
  -h, --help         This text.

Run it in Google Cloud Shell (https://shell.cloud.google.com) or anywhere gcloud is signed in.
USAGE
}

# Enables every API a project component needs, up front. MUST stay in sync with
# infra/connector/gcp/main.tf `google_project_service.apis`. The provisioner is least-privileged (no
# serviceUsageAdmin), so it CANNOT turn an API on mid-apply. This list previously stopped at
# cloudresourcemanager, so a project onboarded via THIS script (the cloud-shell/CLI path) 403'd at
# apply time on database / cache / queue / topic / nosql / secrets / registry / bucket:
#   "Error 403: <X> API has not been used in project ... before or it is disabled"
# Verified against a real max-config apply on GCP.
enable_apis() {
# >>> generated:gcp-apis — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
gcloud services enable \
  iam.googleapis.com \
  sts.googleapis.com \
  iamcredentials.googleapis.com \
  compute.googleapis.com \
  container.googleapis.com \
  dns.googleapis.com \
  cloudresourcemanager.googleapis.com \
  sqladmin.googleapis.com \
  redis.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  servicenetworking.googleapis.com \
  pubsub.googleapis.com \
  firestore.googleapis.com \
  storage.googleapis.com \
  cloudkms.googleapis.com
# <<< generated:gcp-apis
}

# Creates a custom role, or updates its permission set (gcloud undeletes a soft-deleted role).
upsert_role_quietly() {
  local id="$1" title="$2" perms="$3"
  if gcloud iam roles describe "${id}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    gcloud iam roles update "${id}" --project="${PROJECT_ID}" --title="${title}" \
      --permissions="${perms}" --stage=GA --quiet >/dev/null
  else
    gcloud iam roles create "${id}" --project="${PROJECT_ID}" --title="${title}" \
      --permissions="${perms}" --stage=GA --quiet >/dev/null
  fi
}

# One custom role, behind a spinner: `upsert_role <id> <title> <permissions>`.
upsert_role() {
  ui_run "${2} (${1})" upsert_role_quietly "$1" "$2" "$3"
}

# Creates a service account unless it exists. Sets SA_OUTCOME.
ensure_service_account() {
  local name="$1" email="$2" display="$3" description="$4"
  if gcloud iam service-accounts describe "${email}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    SA_OUTCOME="already there"
    return 0
  fi
  gcloud iam service-accounts create "${name}" \
    --project="${PROJECT_ID}" \
    --display-name="${display}" \
    --description="${description}" \
    --quiet >/dev/null || return $?
  SA_OUTCOME="created"
}

# Binds each least-privilege role to the provisioner on the project.
grant_provisioner_roles() {
  local ROLE
  for ROLE in "${PROVISIONER_ROLES[@]}"; do
    gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
      --member="serviceAccount:${SA_EMAIL}" \
      --role="${ROLE}" \
      --condition=None \
      --quiet >/dev/null || return $?
  done
}

# Binds project roles to one account: `grant_project_roles <email> <role>...`.
grant_project_roles() {
  local email="$1" role
  shift
  for role in "$@"; do
    gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
      --member="serviceAccount:${email}" \
      --role="${role}" \
      --condition=None \
      --quiet >/dev/null || return $?
  done
}

# Creates the pool and its OIDC provider, or brings an existing provider to the current issuer,
# audience, mapping and condition on a re-run, so a re-run after a self-hosted console moved to a new
# URL (or with --issuer) repairs the trust rather than keeping the old issuer. Sets POOL_EXISTED (1
# when the pool was already there).
#
# A pool or provider deleted in the last 30 days is soft-deleted: `describe` still finds it, in state
# DELETED, and `create` fails because the id is taken until Google purges it. So a DELETED pool or
# provider is undeleted first and then treated like any existing one; a restored pool counts as new
# for the IAM wait below, because a binding that names it can be refused until IAM has caught up.
ensure_pool_and_provider() {
  local state
  POOL_EXISTED=0
  if state="$(gcloud iam workload-identity-pools describe "${POOL_ID}" --location="global" \
    --format="value(state)" 2>/dev/null)"; then
    if [ "${state}" = "DELETED" ]; then
      gcloud iam workload-identity-pools undelete "${POOL_ID}" --location="global" --quiet >/dev/null || return $?
    else
      POOL_EXISTED=1
    fi
  else
    gcloud iam workload-identity-pools create "${POOL_ID}" \
      --location="global" \
      --display-name="Alethia Identity Pool" \
      --description="Trusts the Alethia OIDC issuer for keyless federation" || return $?
  fi
  if state="$(gcloud iam workload-identity-pools providers describe "${PROVIDER_ID}" \
    --location="global" \
    --workload-identity-pool="${POOL_ID}" --format="value(state)" 2>/dev/null)"; then
    if [ "${state}" = "DELETED" ]; then
      gcloud iam workload-identity-pools providers undelete "${PROVIDER_ID}" \
        --location="global" \
        --workload-identity-pool="${POOL_ID}" --quiet >/dev/null || return $?
    fi
    gcloud iam workload-identity-pools providers update-oidc "${PROVIDER_ID}" \
      --location="global" \
      --workload-identity-pool="${POOL_ID}" \
      --issuer-uri="${ISSUER_URL}" \
      --allowed-audiences="${AUDIENCE}" \
      --attribute-mapping="google.subject=assertion.sub" \
      --attribute-condition="${ATTRIBUTE_CONDITION}" >/dev/null || return $?
  else
    gcloud iam workload-identity-pools providers create-oidc "${PROVIDER_ID}" \
      --location="global" \
      --workload-identity-pool="${POOL_ID}" \
      --issuer-uri="${ISSUER_URL}" \
      --allowed-audiences="${AUDIENCE}" \
      --attribute-mapping="google.subject=assertion.sub" \
      --attribute-condition="${ATTRIBUTE_CONDITION}" \
      --display-name="Alethia OIDC Provider" || return $?
  fi
}

# Binds ONLY this organization's connector subject to the provisioner, and removes a binding an
# earlier version of this script wrote for a subject not scoped to an organization.
bind_workload_identity() {
  gcloud iam service-accounts add-iam-policy-binding "${SA_EMAIL}" \
    --role="roles/iam.workloadIdentityUser" \
    --member="${PRINCIPAL}" \
    --quiet || return $?
  gcloud iam service-accounts remove-iam-policy-binding "${SA_EMAIL}" \
    --role="roles/iam.workloadIdentityUser" \
    --member="${PRINCIPAL_BASE}/alethia-connector" \
    --quiet >/dev/null 2>&1 || true
}

main() {
case " $* " in *" --no-color "*) NO_COLOR=1 ;; esac
ui_init

# Flags first; the long form's env var and positional arguments still work (the Alethia CLI uses them).
ARG1=""
ARG2=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; UI_FINISHED=1; exit 0 ;;
    --org) ORG_ARG="$(ui_flag_value "$1" "${2:-}")"; ALETHIA_CONNECTOR_SUBJECT="alethia:connector:org:${ORG_ARG#alethia:connector:org:}"; shift 2 ;;
    --issuer) ALETHIA_ISSUER_URL="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --pair) PAIR_CODE="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --no-color) shift ;;
    -*) ui_die "Unknown option $1." "Run with --help to see every option." ;;
    *)
      if [ -z "${ARG1}" ]; then ARG1="$1"; elif [ -z "${ARG2}" ]; then ARG2="$1"; else ui_die "Unexpected argument $1." "Run with --help to see every option."; fi
      shift
      ;;
  esac
done
set -- ${ARG1:+"${ARG1}"} ${ARG2:+"${ARG2}"}

ISSUER_URL="${ALETHIA_ISSUER_URL:-${2:-https://alethialabs.io/api/oidc}}"
AUDIENCE="${ALETHIA_GCP_AUDIENCE:-alethia-gcp-wif}" # must equal GCP_TOKEN_AUDIENCE (session/gcp.ts)
POOL_ID="alethia-pool"
PROVIDER_ID="alethia-oidc-provider"
SA_NAME="alethia-provisioner"
# Placeholder token path — Alethia's runner overrides credential_source.file with its own temp
# file at provision time; the console supplies the token programmatically (ignores this path).
TOKEN_FILE="/var/run/alethia/gcp-oidc-token"
# The permission set this script grants is VERSIONED: infra/connector/gcp/permissions.json is the one
# source, written into this script and main.tf alike. The version is stamped in the provisioner
# service account's description, so Alethia can tell a connection made by an older script and refuse
# a plan up front. Re-running this script upgrades an existing connection in place.
# >>> generated:gcp-version — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
CONNECTOR_PERMISSIONS_VERSION="1"
CONNECTOR_VERSION_MARKER="alethia:connector-version"
# <<< generated:gcp-version

if [ -z "${1:-}" ]; then
  usage >&2
  ui_die "Pass the project id to connect." "Find it with: gcloud config get-value project"
fi

PROJECT_ID="$1"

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
if ! command -v gcloud >/dev/null 2>&1; then
  ui_die "The Google Cloud CLI (gcloud) is not installed here." "Run this in Google Cloud Shell (https://shell.cloud.google.com), where it is ready and signed in."
fi
UI_HINT_DEFAULT="Check that 'gcloud config get-value account' is you and that you are Owner of ${PROJECT_ID} (or hold Security Admin and Service Usage Admin)."
UI_TOTAL=10

ui_header "Connect Google Cloud" "Keyless: Workload Identity Federation trusts Alethia's issuer. No service-account key is created or stored."
ui_kv "Project" "${PROJECT_ID}"
ui_kv "Organization" "${SUBJECT#alethia:connector:org:}"

ui_step "Selecting the project"
UI_HINT="Is the project id right, and can you see it? 'gcloud projects list' lists what you can reach."
ui_run "Project ${PROJECT_ID}" gcloud config set project "${PROJECT_ID}"
ui_capture PROJECT_NUMBER gcloud projects describe "${PROJECT_ID}" --format="value(projectNumber)"
ui_detail "Project number: ${PROJECT_NUMBER}"

ui_step "Enabling the APIs Alethia's templates use"
ui_detail "The first time in a project this takes a minute or two; afterwards it is quick."
UI_HINT="Enabling APIs needs Service Usage Admin, and the project needs a billing account linked."
ui_run "Required APIs" enable_apis

SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

ui_step "Service account ${SA_NAME}"
# The description carries the permission set version; the console reads it before every plan.
SA_DESCRIPTION="Used by Alethia to provision GKE clusters and Google Cloud resources (${CONNECTOR_VERSION_MARKER}=${CONNECTOR_PERMISSIONS_VERSION})"
SA_OUTCOME=""
ui_run "${SA_EMAIL}" ensure_service_account "${SA_NAME}" "${SA_EMAIL}" "Alethia Provisioner" "${SA_DESCRIPTION}"
ui_detail "${SA_OUTCOME}"

ui_step "Custom provisioning roles (management only; no data-plane access)"
# Custom roles replace the data-plane-broad predefined admin roles (storage.admin/datastore.owner/
# pubsub.admin/iam.serviceAccountAdmin/browser) — they strip GCS object data, Firestore document data,
# Pub/Sub publish/consume, three SA verbs, and org/folder hierarchy reads. Matches infra/connector/gcp/main.tf.
# Idempotent: create if absent, else update the permission set (gcloud undeletes a soft-deleted role).
# alethiaDnsZoneIam: roles/dns.admin does NOT include the zone-scoped IAM verbs, despite its name.
# Without them google_dns_managed_zone_iam_member 403s on the first DNS-enabled environment.
# alethiaDnsZoneList: the one permission external-dns needs that CANNOT be granted at zone scope
# (managedZones.List(PROJECT) runs before any write). Granted to the standing external-dns account
# below, never to the provisioner. Deliberately not roles/dns.reader, which also exposes every record.
UI_HINT="Creating custom roles needs Role Administrator (roles/iam.roleAdmin) on ${PROJECT_ID}."
# >>> generated:gcp-custom-roles — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
upsert_role alethiaDnsZoneIam "Alethia DNS Zone IAM Binder" \
  "dns.managedZones.getIamPolicy,dns.managedZones.setIamPolicy"
upsert_role alethiaDnsZoneList "Alethia DNS Zone Lister" \
  "dns.managedZones.list"
upsert_role alethiaStorageProvisioner "Alethia Storage Bucket Provisioner" \
  "storage.buckets.create,storage.buckets.delete,storage.buckets.get,storage.buckets.list,storage.buckets.update,storage.buckets.getIamPolicy,storage.buckets.setIamPolicy"
upsert_role alethiaFirestoreProvisioner "Alethia Firestore Provisioner" \
  "datastore.databases.create,datastore.databases.delete,datastore.databases.get,datastore.databases.getMetadata,datastore.databases.list,datastore.databases.update,datastore.indexes.create,datastore.indexes.delete,datastore.indexes.get,datastore.indexes.list,datastore.indexes.update,datastore.operations.get,datastore.operations.list"
upsert_role alethiaPubSubProvisioner "Alethia Pub/Sub Provisioner" \
  "pubsub.topics.create,pubsub.topics.delete,pubsub.topics.get,pubsub.topics.list,pubsub.topics.update,pubsub.topics.attachSubscription,pubsub.subscriptions.create,pubsub.subscriptions.delete,pubsub.subscriptions.get,pubsub.subscriptions.list,pubsub.subscriptions.update"
upsert_role alethiaServiceAccountProvisioner "Alethia Add-on SA Provisioner" \
  "iam.serviceAccounts.create,iam.serviceAccounts.delete,iam.serviceAccounts.get,iam.serviceAccounts.list,iam.serviceAccounts.update,iam.serviceAccounts.getIamPolicy,iam.serviceAccounts.setIamPolicy"
upsert_role alethiaProjectReader "Alethia Project Reader" \
  "resourcemanager.projects.get,serviceusage.services.get"
# <<< generated:gcp-custom-roles

ui_step "Least-privilege roles for the service account"
# Predefined roles for services whose Google-maintained admin set is tightly scoped + churns (GKE, etc.),
# plus the six custom roles above. In place of account-wide roles/editor. Matches infra/connector/gcp/main.tf.
# >>> generated:gcp-provisioner-roles — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
PROVISIONER_ROLES=(
  roles/container.admin
  roles/compute.networkAdmin
  roles/compute.securityAdmin
  roles/servicenetworking.networksAdmin
  roles/cloudsql.admin
  roles/redis.admin
  roles/dns.admin
  roles/artifactregistry.admin
  roles/secretmanager.admin
  roles/cloudkms.admin
  roles/iam.serviceAccountUser
  "projects/${PROJECT_ID}/roles/alethiaDnsZoneIam"
  "projects/${PROJECT_ID}/roles/alethiaStorageProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaFirestoreProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaPubSubProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaServiceAccountProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaProjectReader"
)
# <<< generated:gcp-provisioner-roles
UI_HINT="Granting project roles needs Project IAM Admin (or Owner) on ${PROJECT_ID}."
ui_run "${#PROVISIONER_ROLES[@]} role bindings on ${PROJECT_ID}" grant_provisioner_roles
# Stamp the permission set this run granted. Updating an existing account is what makes a re-run an
# upgrade the console can see; the roles above are already updated in place.
ui_run "Version stamp ${CONNECTOR_VERSION_MARKER}=${CONNECTOR_PERMISSIONS_VERSION}" gcloud iam service-accounts update "${SA_EMAIL}" --description="${SA_DESCRIPTION}" --quiet

ui_step "Keyless Cloud SQL app identity"
# The account your APPLICATION workloads impersonate to reach Cloud SQL without a password. Created
# and granted HERE, by you, rather than by the provisioner: roles/cloudsql.client and
# roles/cloudsql.instanceUser can only be granted at PROJECT scope (a Cloud SQL instance is not
# IAM-policy-bearing), and writing a project binding needs resourcemanager.projects.setIamPolicy —
# owner-equivalent, which the provisioner deliberately does not hold. Matches infra/connector/gcp/main.tf.
#
# One account per project: every Alethia environment here shares this database identity. What each
# may DO inside a database is still scoped by the SQL GRANTs Alethia issues per database.
APP_DB_SA_NAME="alethia-appdb"
APP_DB_SA_EMAIL="${APP_DB_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
ui_run "${APP_DB_SA_EMAIL}" ensure_service_account "${APP_DB_SA_NAME}" "${APP_DB_SA_EMAIL}" \
  "Alethia app → Cloud SQL (keyless)" \
  "Impersonated by Alethia app workloads via GKE Workload Identity to log in to Cloud SQL with an IAM token instead of a password"
# Least-privilege: connect + IAM login only. Deliberately NOT cloudsql.admin / instanceAdmin, and
# neither role carries setIamPolicy, so this account cannot escalate.
ui_run "Cloud SQL connect + IAM login (nothing more)" grant_project_roles "${APP_DB_SA_EMAIL}" roles/cloudsql.client roles/cloudsql.instanceUser

ui_step "Standing external-dns identity"
# external-dns must LIST Cloud DNS zones before it writes a record, and that permission is
# project-level — no zone-scoped binding can confer it. Writing the project binding needs
# resourcemanager.projects.setIamPolicy, which is self-escalating and which the provisioner
# deliberately does not hold, so it is granted ONCE here with your admin credential rather than
# handed to Alethia. Same reasoning as service enablement. Matches infra/connector/gcp/main.tf.
#
# One account per project: every Alethia environment shares it. All it can do project-wide is list
# zone NAMES — every record WRITE is granted per environment, scoped to that environment's own zone.
EXTDNS_SA_NAME="alethia-external-dns"
EXTDNS_SA_EMAIL="${EXTDNS_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
ui_run "${EXTDNS_SA_EMAIL}" ensure_service_account "${EXTDNS_SA_NAME}" "${EXTDNS_SA_EMAIL}" \
  "Alethia external-dns" \
  "Impersonated by external-dns via GKE Workload Identity. Holds only dns.managedZones.list project-wide; every record write is granted per-environment at zone scope"
ui_run "Zone list (names only, no records)" grant_project_roles "${EXTDNS_SA_EMAIL}" "projects/${PROJECT_ID}/roles/alethiaDnsZoneList"

ui_step "Workload Identity Pool and OIDC provider"
# Only Alethia connector subjects may federate through this pool's provider at all.
ATTRIBUTE_CONDITION="assertion.sub.startsWith('alethia:connector:org:')"
POOL_EXISTED=0
UI_HINT="Workload Identity Pools need Workload Identity Pool Admin (roles/iam.workloadIdentityPoolAdmin) on ${PROJECT_ID}."
ui_run "Pool ${POOL_ID}, provider for ${ISSUER_URL}" ensure_pool_and_provider

# Bind ONLY this organization's connector subject (never the whole pool) to the provisioner SA. The
# binding is the per-organization control; the provider's attribute condition above admits only
# Alethia connector subjects into the pool at all.
PRINCIPAL_BASE="principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/subject"
PRINCIPAL="${PRINCIPAL_BASE}/${SUBJECT}"

ui_step "Letting this organization act as the service account"
if [ "${POOL_EXISTED}" != 1 ]; then
  ui_wait "Waiting for IAM to see the new pool" 10 "A binding that names a brand-new pool can be refused until IAM has caught up."
fi
ui_run "Binding for ${SUBJECT}" bind_workload_identity

OUTPUT_FILE="alethia-wif-config.json"

ui_step "Credential configuration"
ui_run "${OUTPUT_FILE} (no key in it: it points at a token file)" gcloud iam workload-identity-pools create-cred-config \
  "projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}" \
  --service-account="${SA_EMAIL}" \
  --credential-source-file="${TOKEN_FILE}" \
  --credential-source-type="text" \
  --output-file="${OUTPUT_FILE}"

ui_pair_send "${ISSUER_URL}" "${SUBJECT#alethia:connector:org:}" "$(printf '"cloud":"gcp","projectId":%s,"projectNumber":%s' "$(ui_json_str "${PROJECT_ID}")" "$(ui_json_str "${PROJECT_NUMBER}")")"

ui_done "Google Cloud is ready for Alethia"
echo "  Enter these two values in the Alethia connect sheet:"
echo ""
echo "    Project ID:      ${PROJECT_ID}"
echo "    Project Number:  ${PROJECT_NUMBER}"
echo ""
echo "  Optional — for password-free (keyless) Cloud SQL auth, also set in Alethia:"
echo ""
echo "    cloud_sql_app_service_account_email: ${APP_DB_SA_EMAIL}"
echo ""
echo "  Leave it unset and your apps keep using password authentication."
echo ""
echo "  REQUIRED if you enable DNS — external-dns cannot list Cloud DNS zones without it,"
echo "  and it will crash-loop on 403 while its Application still reports Synced:"
echo ""
echo "    external_dns_service_account_email: ${EXTDNS_SA_EMAIL}"
echo ""
if [ "${UI_PAIRED:-0}" = 1 ]; then
  printf '  %sNext:%s the Alethia connect sheet has the two values. Check the project it names, then Connect.\n' "${C_BOLD}" "${C_RESET}"
else
  printf '  %sNext:%s paste the two values (or this whole output) into the Alethia connect sheet, then Connect.\n' "${C_BOLD}" "${C_RESET}"
fi
echo "  (Advanced / Terraform: the full credential config is below and in ${OUTPUT_FILE}.)"
echo ""
echo "--- START CONFIG (copy everything below until END CONFIG) ---"
cat "${OUTPUT_FILE}"
echo ""
echo "--- END CONFIG ---"
}

main "$@"
