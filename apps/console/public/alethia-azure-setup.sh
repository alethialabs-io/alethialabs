#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Keyless Azure connector setup — customer-side, no platform Entra app.
#
#   curl -fsSL https://get.alethialabs.io/azure | bash -s -- <subscription-id> --org <organization-id> [--rg <group>]
#
# (The Alethia connect sheet shows that line with your ids filled in. The long form still works:
# ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<id> [ALETHIA_AZURE_RESOURCE_GROUP=<group>]
# bash alethia-azure-setup.sh <subscription-id> [issuer-url]. Run with --help for every option.)
#
# Azure federation is implemented by Entra ID, but this creates NO App Registration and NO
# client secret. It creates, in YOUR subscription, a User-Assigned Managed Identity (a plain
# ARM resource — no directory-admin rights) with a federated-identity credential that trusts
# the Alethia OIDC issuer. Alethia authenticates AS that identity by presenting a short-lived
# assertion its issuer mints (subject: your organization's connector subject, audience
# `api://AzureADTokenExchange`).
# You grant it a least-privilege role on the subscription and paste three public ids back —
# parity with the GCP Workload Identity Federation model. You store no secret.
#
# RESOURCE-GROUP SCOPE (opt-in). Pass --rg <name> (or set ALETHIA_AZURE_RESOURCE_GROUP=<name>) and the
# role is assigned on that ONE resource group instead of the subscription — for a team that holds Owner
# or User Access Administrator on a group and nothing above it, or a subscription shared with other
# teams. The group is used if it exists and created if it does not (creating one needs rights on the
# subscription). In that mode:
#   - the managed identity does NOT live in that group: it stays in its own group (alethia-connector,
#     created here, or ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP), which the role is never assigned on;
#   - the custom role's only assignable scope is the group, and it is named
#     "Alethia Provisioner - <group> (<first 8 of the subscription id>)", because role names are
#     unique across a tenant;
#   - the role cannot change or delete the group itself, and holds nothing at subscription scope;
#   - the resource providers the templates use are checked up front and registered if they are not
#     (registration is a subscription action the provisioner cannot perform);
#   - a separate, read-only "Alethia Catalog Reader" role is assigned on the subscription for the
#     region, VM size, quota and version catalog only — no resource is readable through it. Skip it
#     with ALETHIA_AZURE_CATALOG_READER=0; the console then offers only what it can see.
#
# THE IDENTITY CANNOT CHANGE ITSELF (both scopes). The provisioner must be able to write federated
# credentials — the project templates create them for in-cluster workload identities — and Azure RBAC
# cannot narrow that by resource (ABAC conditions exist only for Storage data actions). So the trust
# on THIS identity is protected by a ReadOnly management lock on the identity, which inherits to its
# federated credentials and overrides every role. The provisioner holds no Microsoft.Authorization/locks
# action and cannot remove it; re-running this script, as an Owner, lifts and restores it. The identity
# is also given Reader on itself, so Alethia can see that lock and say so if it is missing. Skip the
# lock with ALETHIA_AZURE_LOCK_IDENTITY=0 (not recommended).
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

# The usage text, for --help and a missing subscription id.
usage() {
  cat <<'USAGE'
Connect an Azure subscription to Alethia (keyless: no app registration, no client secret).

  curl -fsSL https://get.alethialabs.io/azure | bash -s -- <subscription-id> --org <organization-id> [options]

Options:
  --org <id>              Your Alethia organization id (the connect sheet fills it in).
  --rg <group>            Scope Alethia to ONE resource group instead of the whole subscription.
  --identity-rg <group>   With --rg: the group the managed identity lives in (default alethia-connector).
  --location <region>     Region for the identity's resource group (default: the first your policy allows).
  --issuer <url>          A self-hosted Alethia's OIDC issuer (default https://alethialabs.io/api/oidc).
  --pair <code>           The one-time code the connect sheet adds: the values go back to the sheet.
  --no-color              Plain output (so does NO_COLOR=1, or a pipe).
  -h, --help              This text.

Run it in Azure Cloud Shell (https://shell.azure.com) or anywhere the az CLI is signed in.
USAGE
}

# Reuses an existing group's region on a re-run (a region is fixed at creation), else creates the group
# in the first candidate region the subscription's Allowed-Locations policy permits — skipping
# RequestDisallowedByAzure and surfacing any other error (auth/quota) verbatim. Sets LOCATION and
# RG_OUTCOME ("reused" or "created").
create_rg_in_allowed_location() {
	local name="${1:-${RG_NAME}}"
	local existing
	existing=$(az group show --name "${name}" --query location -o tsv 2>/dev/null || true)
	if [ -n "${existing}" ]; then
		LOCATION="${existing}"
		RG_OUTCOME="reused"
		return 0
	fi
	local loc err
	for loc in "${CANDIDATE_LOCATIONS[@]}"; do
		[ -z "${loc}" ] && continue
		if err=$(az group create --name "${name}" --location "${loc}" -o none 2>&1); then
			LOCATION="${loc}"
			RG_OUTCOME="created"
			return 0
		fi
		if printf '%s' "${err}" | grep -qiE 'RequestDisallowedByAzure|disallowed'; then
			echo "${loc} is disallowed by your subscription's region policy — trying the next region..." >&2
			continue
		fi
		# A different failure (auth, quota, …) — surface it and stop.
		printf '%s\n' "${err}" >&2
		return 1
	done
	echo "None of the candidate regions were allowed by your subscription's Allowed-Locations policy." >&2
	return 1
}

# Registration is a subscription action (<namespace>/register/action). The provisioner is scoped to one
# group and cannot do it, so it is done here, as you — or named for an admin who can. Sets UNREGISTERED
# (space-separated) and REGISTER_REQUESTED (a count).
check_resource_providers() {
	UNREGISTERED=""
	REGISTER_REQUESTED=0
	local ns state
	for ns in "${REQUIRED_RESOURCE_PROVIDERS[@]}"; do
		state=$(az provider show --namespace "${ns}" --query registrationState -o tsv 2>/dev/null || echo "Unknown")
		if [ "${state}" = "Registered" ]; then continue; fi
		if az provider register --namespace "${ns}" -o none 2>/dev/null; then
			REGISTER_REQUESTED=$((REGISTER_REQUESTED + 1))
		else
			UNREGISTERED="${UNREGISTERED} ${ns}"
		fi
	done
	return 0
}

# Creates the federated credential, or updates it on a re-run. Sets FIC_OUTCOME.
ensure_federated_credential() {
	if az identity federated-credential show \
		--name "${FIC_NAME}" --identity-name "${UAMI_NAME}" --resource-group "${RG_NAME}" >/dev/null 2>&1; then
		FIC_OUTCOME="updated"
		az identity federated-credential update \
			--name "${FIC_NAME}" --identity-name "${UAMI_NAME}" --resource-group "${RG_NAME}" \
			--issuer "${ISSUER_URL}" --subject "${SUBJECT}" --audiences "${AUDIENCE}" -o none || return $?
	else
		FIC_OUTCOME="created"
		az identity federated-credential create \
			--name "${FIC_NAME}" --identity-name "${UAMI_NAME}" --resource-group "${RG_NAME}" \
			--issuer "${ISSUER_URL}" --subject "${SUBJECT}" --audiences "${AUDIENCE}" -o none || return $?
	fi
}

# Creates the provisioner's custom role from ROLE_JSON, or updates it when the name exists at the scope.
upsert_provisioner_role() {
	if az role definition list --name "${ROLE_NAME}" --scope "${ROLE_SCOPE}" --query "[0].roleName" -o tsv 2>/dev/null | grep -q .; then
		az role definition update --role-definition "${ROLE_JSON}" -o none || return $?
	else
		az role definition create --role-definition "${ROLE_JSON}" -o none || return $?
	fi
}

# Re-applies the provisioner's role assignment with the current ABAC condition. Azure cannot update an
# assignment's condition in place, and a plain "skip if exists" would strand an old (too-narrow)
# condition on a re-run, so an existing assignment is deleted and created again.
assign_provisioner_role() {
	local EXISTING_ROLE
	EXISTING_ROLE=$(az role assignment list \
		--assignee "${PRINCIPAL_ID}" \
		--role "${ROLE_NAME}" \
		--scope "${ROLE_SCOPE}" \
		--query "[0].id" -o tsv 2>/dev/null || true)
	if [ -n "${EXISTING_ROLE}" ]; then
		az role assignment delete --ids "${EXISTING_ROLE}" -o none || true
	fi
	az role assignment create \
		--assignee-object-id "${PRINCIPAL_ID}" \
		--assignee-principal-type ServicePrincipal \
		--role "${ROLE_NAME}" \
		--scope "${ROLE_SCOPE}" \
		--condition "${CONDITION}" \
		--condition-version "2.0" \
		-o none
}

# Lowercases a scope: ARM compares scopes case-insensitively (tr, which bash 3.2 on macOS also runs).
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# Removes the identity's Alethia Provisioner assignments outside the scoped group and collects every
# other assignment outside it. Sets REMOVED and FOREIGN ("<role> on <scope>|<assignment id>"), one per
# line. Kept: anything inside the group, Reader on the identity itself, and the read-only catalog role.
confine_identity() {
	local outside scope_lc identity_lc a_id a_scope a_role a_scope_lc
	outside=$(az role assignment list --assignee "${PRINCIPAL_ID}" --all \
		--query "[].[id, scope, roleDefinitionName]" -o tsv 2>/dev/null || true)
	scope_lc=$(lower "${ROLE_SCOPE}")
	identity_lc=$(lower "${IDENTITY_ID}")
	while IFS=$'\t' read -r a_id a_scope a_role; do
		[ -z "${a_id}" ] && continue
		a_scope_lc=$(lower "${a_scope}")
		case "${a_scope_lc}" in
			"${scope_lc}" | "${scope_lc}"/*) continue ;; # inside the scoped group
			"${identity_lc}") continue ;;              # Reader on the identity itself
		esac
		case "${a_role}" in
			"${CATALOG_READER_BASE_NAME} ("*) continue ;; # read-only catalog, by design
			"${ROLE_BASE_NAME}" | "${ROLE_BASE_NAME} - "*)
				az role assignment delete --ids "${a_id}" -o none || return $?
				REMOVED="${REMOVED}${a_role} on ${a_scope}
"
				;;
			*) FOREIGN="${FOREIGN}${a_role} on ${a_scope}|${a_id}
" ;;
		esac
	done <<< "${outside}"
}

# Creates (or updates) the read-only catalog role on the subscription and assigns it once.
assign_catalog_reader() {
	if az role definition list --name "${CATALOG_NAME}" --query "[0].roleName" -o tsv 2>/dev/null | grep -q .; then
		az role definition update --role-definition "${CATALOG_JSON}" -o none || return $?
	else
		az role definition create --role-definition "${CATALOG_JSON}" -o none || return $?
	fi
	if az role assignment list --assignee "${PRINCIPAL_ID}" --role "${CATALOG_NAME}" \
		--scope "/subscriptions/${SUBSCRIPTION_ID}" --query "[0].id" -o tsv 2>/dev/null | grep -q .; then
		return 0
	fi
	az role assignment create --assignee-object-id "${PRINCIPAL_ID}" --assignee-principal-type ServicePrincipal \
		--role "${CATALOG_NAME}" --scope "/subscriptions/${SUBSCRIPTION_ID}" -o none
}

# Reader on itself first (a lock would refuse the assignment), so Alethia can see the lock; then the lock.
lock_identity() {
	if ! az role assignment list --assignee "${PRINCIPAL_ID}" --role "${READER_ROLE_ID}" --scope "${IDENTITY_ID}" \
		--query "[0].id" -o tsv 2>/dev/null | grep -q .; then
		az role assignment create --assignee-object-id "${PRINCIPAL_ID}" --assignee-principal-type ServicePrincipal \
			--role "${READER_ROLE_ID}" --scope "${IDENTITY_ID}" -o none || return $?
	fi
	if [ "${LOCK_IDENTITY}" != "0" ]; then
		az lock create --name "${LOCK_NAME}" --lock-type ReadOnly --resource-group "${RG_NAME}" \
			--resource-name "${UAMI_NAME}" --resource-type Microsoft.ManagedIdentity/userAssignedIdentities \
			--notes "Alethia: the provisioner may not change its own trust. Re-run alethia-azure-setup.sh to update it." -o none || return $?
	fi
}

main() {
case " $* " in *" --no-color "*) NO_COLOR=1 ;; esac
ui_init

# Flags first; the long form's env vars and positional arguments still work (the Alethia CLI uses them).
ARG1=""
ARG2=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; UI_FINISHED=1; exit 0 ;;
    --org) ORG_ARG="$(ui_flag_value "$1" "${2:-}")"; ALETHIA_CONNECTOR_SUBJECT="alethia:connector:org:${ORG_ARG#alethia:connector:org:}"; shift 2 ;;
    --rg | --resource-group) ALETHIA_AZURE_RESOURCE_GROUP="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --identity-rg | --identity-resource-group) ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
    --location) ALETHIA_AZURE_LOCATION="$(ui_flag_value "$1" "${2:-}")"; shift 2 ;;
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

if [ -z "${1:-}" ]; then
  usage >&2
  ui_die "Pass the subscription id to connect." "Find it with: az account show --query id -o tsv"
fi

SUBSCRIPTION_ID="$1"
# The Alethia OIDC issuer the managed identity federates off. Defaults to the hosted issuer;
# a self-hosted console passes its own (--issuer, ALETHIA_ISSUER_URL env or arg 2). MUST match
# issuerUrl() (lib/oidc/issuer.ts).
ISSUER_URL="${ALETHIA_ISSUER_URL:-${2:-https://alethialabs.io/api/oidc}}"
# The audience the Alethia issuer mints for Azure — MUST match AZURE_TOKEN_AUDIENCE
# (lib/cloud-providers/session/azure.ts).
AUDIENCE="api://AzureADTokenExchange"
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
# Region + names for the connector resource group + identity (metadata only; clusters land elsewhere).
# The region is functionally irrelevant — a UAMI is just an identity, federation doesn't care where it
# lives — but the subscription's Allowed-Locations Azure Policy still gates WHERE it can be created, and
# many subscriptions disallow `eastus`. So we don't hardcode: an explicit ALETHIA_AZURE_LOCATION wins,
# otherwise we auto-pick the first region the policy permits (see create_rg_in_allowed_location above).
CANDIDATE_LOCATIONS=("${ALETHIA_AZURE_LOCATION:-}" westeurope northeurope eastus westus2 uksouth germanywestcentral centralus)
LOCATION=""
RG_OUTCOME=""
RG_NAME="alethia-connector"
UAMI_NAME="alethia-provisioner"
FIC_NAME="alethia-connector"
ROLE_BASE_NAME="Alethia Provisioner"
ROLE_NAME="${ROLE_BASE_NAME}"
# The resource-group scope (see the header). Empty — the default — is the subscription scope.
SCOPE_RG="${ALETHIA_AZURE_RESOURCE_GROUP:-}"
IDENTITY_RG="${ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP:-}"
CATALOG_READER="${ALETHIA_AZURE_CATALOG_READER:-1}"
LOCK_IDENTITY="${ALETHIA_AZURE_LOCK_IDENTITY:-1}"
# Re-create the identity in its own group when an earlier setup put it in the scoped group.
MIGRATE_IDENTITY="${ALETHIA_AZURE_MIGRATE_IDENTITY:-0}"
LOCK_NAME="alethia-identity-readonly"
# Built-in Reader: the identity reads itself (and so the lock on itself), nothing else.
READER_ROLE_ID="acdd72a7-3385-48ef-bd42-f606fba81ae7"
# Azure's resource group rule: 1-90 letters, digits, underscores, parentheses, hyphens and periods,
# not ending in a period. Checked here so a typo fails before anything is created.
RG_RE='^[-A-Za-z0-9_.()]{1,90}$'
for group in "${SCOPE_RG}" "${IDENTITY_RG}"; do
  if [ -n "${group}" ] && { [[ ! "${group}" =~ ${RG_RE} ]] || [[ "${group}" == *. ]]; }; then
    ui_die "'${group}' is not a valid Azure resource group name." "1-90 letters, digits, _ . ( ) -, not ending in a period."
  fi
done
if [ -n "${IDENTITY_RG}" ] && [ -z "${SCOPE_RG}" ]; then
  ui_die "--identity-rg (ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP) only applies with --rg (ALETHIA_AZURE_RESOURCE_GROUP)."
fi
# The identity's group must be one the provisioner role is NOT assigned on.
if [ -n "${SCOPE_RG}" ] && [ "${IDENTITY_RG:-${RG_NAME}}" = "${SCOPE_RG}" ]; then
  ui_die "The managed identity cannot live in the group it provisions into (${SCOPE_RG})." \
    "The role there could rewrite its own trust. Use a separate group with --identity-rg <group>."
fi
if ! command -v az >/dev/null 2>&1; then
  ui_die "The Azure CLI (az) is not installed here." "Run this in Azure Cloud Shell (https://shell.azure.com), where it is ready and signed in."
fi
UI_HINT_DEFAULT="Check that 'az account show' is the subscription you meant and that you are Owner (or User Access Administrator) on it."

# >>> generated:azure-scope — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
SUBSCRIPTION_NOT_ACTIONS=''
RESOURCE_GROUP_NOT_ACTIONS='"Microsoft.Resources/subscriptions/resourceGroups/write","Microsoft.Resources/subscriptions/resourceGroups/delete","*/register/action","Microsoft.KeyVault/locations/deletedVaults/read","Microsoft.KeyVault/locations/deletedVaults/purge/action","Microsoft.KeyVault/locations/operationResults/read"'
REQUIRED_RESOURCE_PROVIDERS=(Microsoft.ContainerService Microsoft.Compute Microsoft.Network Microsoft.Storage Microsoft.KeyVault Microsoft.ManagedIdentity Microsoft.DBforPostgreSQL Microsoft.DBforMySQL Microsoft.Cache Microsoft.ContainerRegistry Microsoft.ServiceBus Microsoft.DocumentDB Microsoft.OperationalInsights Microsoft.Insights)
CATALOG_READER_BASE_NAME="Alethia Catalog Reader"
CATALOG_READER_DESCRIPTION="Read-only Azure catalog for an Alethia connection scoped to one resource group: regions, VM sizes, quotas and service versions. No resource in the subscription is readable through it."
# Microsoft.Resources/subscriptions/locations/read: The regions this subscription can deploy to (region picker, capability sync).
# Microsoft.Resources/subscriptions/providers/read: Which resource providers are registered, so a design is refused before an apply that would fail with MissingSubscriptionRegistration.
# Microsoft.Compute/skus/read: The VM sizes offered per region (node size picker).
# Microsoft.Compute/locations/usages/read: Per-family vCPU quota, so a cluster larger than the quota is refused at design time.
# Microsoft.Network/locations/usages/read: Network quotas (public IPs, load balancers) for the same reason.
# Microsoft.ContainerService/locations/kubernetesversions/read: The AKS versions a region supports.
# Microsoft.DBforPostgreSQL/locations/capabilities/read: The PostgreSQL flexible-server versions and SKUs a region supports.
# Microsoft.DBforMySQL/locations/capabilities/read: The MySQL flexible-server versions and SKUs a region supports.
CATALOG_READER_ACTIONS='"Microsoft.Resources/subscriptions/locations/read","Microsoft.Resources/subscriptions/providers/read","Microsoft.Compute/skus/read","Microsoft.Compute/locations/usages/read","Microsoft.Network/locations/usages/read","Microsoft.ContainerService/locations/kubernetesversions/read","Microsoft.DBforPostgreSQL/locations/capabilities/read","Microsoft.DBforMySQL/locations/capabilities/read"'
# <<< generated:azure-scope
if [ -n "${SCOPE_RG}" ]; then
  RG_NAME="${IDENTITY_RG:-${RG_NAME}}"
  ROLE_NAME="${ROLE_BASE_NAME} - ${SCOPE_RG} (${SUBSCRIPTION_ID:0:8})"
  ROLE_SCOPE="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${SCOPE_RG}"
  ROLE_NOT_ACTIONS="${RESOURCE_GROUP_NOT_ACTIONS}"
  SCOPE_LABEL="resource group ${SCOPE_RG} (the role reaches nothing outside it)"
  UI_TOTAL=10
  if [ "${CATALOG_READER}" != "0" ]; then UI_TOTAL=11; fi
else
  ROLE_SCOPE="/subscriptions/${SUBSCRIPTION_ID}"
  ROLE_NOT_ACTIONS="${SUBSCRIPTION_NOT_ACTIONS}"
  SCOPE_LABEL="the whole subscription"
  UI_TOTAL=8
fi

ui_header "Connect Azure" "Keyless: a managed identity in your subscription trusts Alethia's issuer. No secret is created or stored."
ui_kv "Subscription" "${SUBSCRIPTION_ID}"
ui_kv "Scope" "${SCOPE_LABEL}"
ui_kv "Organization" "${SUBJECT#alethia:connector:org:}"

ui_step "Selecting the subscription"
UI_HINT="Is the id right, and are you signed in to its tenant? 'az account list -o table' lists what you can reach."
ui_run "Subscription ${SUBSCRIPTION_ID}" az account set --subscription "${SUBSCRIPTION_ID}"
ui_capture TENANT_ID az account show --query tenantId -o tsv
ui_detail "Tenant ID: ${TENANT_ID}"

if [ -n "${SCOPE_RG}" ]; then
  ui_step "Resource groups"
  UI_HINT="Creating a resource group needs Contributor on the subscription. Ask for the group to be created, or pass an allowed region with --location <region>."
  ui_run "Resource group ${SCOPE_RG}" create_rg_in_allowed_location "${SCOPE_RG}"
  ui_detail "${RG_OUTCOME} in ${LOCATION}"
  SCOPE_LOCATION="${LOCATION}"
  # An earlier setup (before the identity had its own group) put it in the scoped group. Keep using it,
  # so the connection keeps its client id and keeps working; it is locked below like any other. Moving it
  # means a new identity (a new client id), so it is done only when asked.
  if [ "${MIGRATE_IDENTITY}" != "1" ] && az identity show --name "${UAMI_NAME}" --resource-group "${SCOPE_RG}" -o none 2>/dev/null; then
    ui_warn "The managed identity ${UAMI_NAME} is in ${SCOPE_RG}, the group it provisions into." \
      "It keeps working, and it is locked below, but the safe place for it is its own group. To move it," \
      "re-run with ALETHIA_AZURE_MIGRATE_IDENTITY=1 (that creates a new identity in ${RG_NAME}: paste its" \
      "Client ID into Alethia with Re-run setup), then delete the old one:" \
      "  az identity delete --name ${UAMI_NAME} --resource-group ${SCOPE_RG}"
    RG_NAME="${SCOPE_RG}"
  elif [ -n "${IDENTITY_RG}" ]; then
    # A group you named must already exist: it is your choice where the identity lives.
    if ! az group show --name "${RG_NAME}" -o none 2>/dev/null; then
      ui_die "--identity-rg ${RG_NAME} does not exist (or you cannot read it)."
    fi
    ui_ok "Identity group ${RG_NAME}"
  else
    UI_HINT="Ask for an existing group the role will NOT be assigned on, and pass it with --identity-rg <group>."
    ui_run "Identity group ${RG_NAME} (separate, so the role can never reach the identity)" create_rg_in_allowed_location "${RG_NAME}"
  fi
  LOCATION="${SCOPE_LOCATION}"

  ui_step "Resource providers the templates use"
  ui_run "${#REQUIRED_RESOURCE_PROVIDERS[@]} resource providers" check_resource_providers
  if [ "${REGISTER_REQUESTED}" -gt 0 ]; then
    ui_detail "${REGISTER_REQUESTED} registration(s) requested; Azure finishes them in the background."
  fi
  if [ -n "${UNREGISTERED}" ]; then
    ui_warn "These resource providers are not registered and you cannot register them:"
    for ns in ${UNREGISTERED}; do
      printf '        az provider register --subscription %s --namespace %s\n' "${SUBSCRIPTION_ID}" "${ns}" >&2
    done
    printf '      Ask a subscription Owner or Contributor to run those. A deploy that needs one fails until then.\n' >&2
  fi
else
  ui_step "Resource group ${RG_NAME}"
  UI_HINT="Pass a region your policy allows with --location <region>, or check you can create resource groups."
  ui_run "Resource group ${RG_NAME}" create_rg_in_allowed_location
  ui_detail "${RG_OUTCOME} in ${LOCATION}"
fi

ui_step "Managed identity ${UAMI_NAME}"
# A re-run first lifts the lock this script put on the identity, so the identity and its trust can be
# updated; it is restored at the end. An identity that already exists has also already replicated, so
# the propagation wait below is skipped.
IDENTITY_EXISTED=0
if az identity show --name "${UAMI_NAME}" --resource-group "${RG_NAME}" -o none 2>/dev/null; then
  IDENTITY_EXISTED=1
  az lock delete --name "${LOCK_NAME}" --resource-group "${RG_NAME}" --resource-name "${UAMI_NAME}" \
    --resource-type Microsoft.ManagedIdentity/userAssignedIdentities -o none >/dev/null 2>&1 || true
fi
# Idempotent — az identity create reconciles an existing identity.
ui_run "Identity ${UAMI_NAME} in ${RG_NAME}" az identity create --name "${UAMI_NAME}" --resource-group "${RG_NAME}" --location "${LOCATION}" -o none
ui_capture CLIENT_ID az identity show --name "${UAMI_NAME}" --resource-group "${RG_NAME}" --query clientId -o tsv
ui_capture PRINCIPAL_ID az identity show --name "${UAMI_NAME}" --resource-group "${RG_NAME}" --query principalId -o tsv
IDENTITY_ID="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${RG_NAME}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${UAMI_NAME}"
if [ "${IDENTITY_EXISTED}" = 1 ]; then ui_detail "already there; updated"; else ui_detail "created in ${LOCATION}"; fi
ui_detail "Client ID: ${CLIENT_ID}"

ui_step "Federated credential"
# The credential that lets Alethia's minted assertion be exchanged for a token AS this identity.
FIC_OUTCOME=""
ui_run "Trust for Alethia's issuer, this organization only" ensure_federated_credential
ui_detail "${FIC_OUTCOME}: ${ISSUER_URL} -> ${SUBJECT}"

ui_step "Least-privilege role '${ROLE_NAME}'"
# Enumerates only the actions Alethia's project templates need — in place of Contributor
# (which is both over-broad AND lacks roleAssignments/write the templates require). The set is
# VERSIONED: infra/connector/azure/permissions.json is the one source, written into this script and
# main.tf alike, and the version is stamped in the role's description so Alethia can tell a
# connection made by an older script and refuse a plan up front. Re-running this script updates the
# role and re-creates the assignment, so it upgrades an existing connection in place.
ROLE_JSON="${UI_TMP}/role.json"
# >>> generated:azure-role — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
cat > "${ROLE_JSON}" <<JSON
{
  "Name": "${ROLE_NAME}",
  "Description": "Least-privilege provisioning role for Alethia — scoped to the services Alethia creates. (alethia:connector-version=1)",
  "Actions": [
    "Microsoft.Resources/subscriptions/resourceGroups/read","Microsoft.Resources/subscriptions/resourceGroups/write","Microsoft.Resources/subscriptions/resourceGroups/delete","Microsoft.Resources/subscriptions/read","Microsoft.Resources/subscriptions/resourceGroups/resources/read","Microsoft.Resources/deployments/*","*/register/action",
    "Microsoft.ContainerService/managedClusters/*","Microsoft.ContainerService/locations/*/read",
    "Microsoft.Network/virtualNetworks/*","Microsoft.Network/networkSecurityGroups/*","Microsoft.Network/publicIPAddresses/*","Microsoft.Network/natGateways/*","Microsoft.Network/routeTables/*","Microsoft.Network/dnsZones/*","Microsoft.Network/privateDnsZones/*","Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies/*",
    "Microsoft.DBforPostgreSQL/flexibleServers/*","Microsoft.Cache/redis/*","Microsoft.ContainerRegistry/registries/*","Microsoft.Storage/storageAccounts/*","Microsoft.ServiceBus/namespaces/*","Microsoft.DocumentDB/databaseAccounts/*",
    "Microsoft.ManagedIdentity/userAssignedIdentities/*",
    "Microsoft.KeyVault/vaults/*",
    "Microsoft.KeyVault/locations/deletedVaults/read","Microsoft.KeyVault/locations/deletedVaults/purge/action","Microsoft.KeyVault/locations/operationResults/read",
    "Microsoft.Authorization/roleAssignments/read","Microsoft.Authorization/roleAssignments/write","Microsoft.Authorization/roleAssignments/delete","Microsoft.Authorization/roleDefinitions/read"
  ],
  "DataActions": ["Microsoft.KeyVault/vaults/secrets/*","Microsoft.KeyVault/vaults/keys/*"],
  "NotActions": [${ROLE_NOT_ACTIONS}],
  "NotDataActions": ["Microsoft.KeyVault/vaults/keys/decrypt/action","Microsoft.KeyVault/vaults/keys/unwrap/action","Microsoft.KeyVault/vaults/keys/sign/action","Microsoft.KeyVault/vaults/keys/release/action"],
  "AssignableScopes": ["${ROLE_SCOPE}"]
}
JSON
# <<< generated:azure-role
UI_HINT="Creating a custom role needs Owner or User Access Administrator on ${ROLE_SCOPE}."
ui_run "Role definition" upsert_provisioner_role

ui_step "Entra ID replication"
if [ "${IDENTITY_EXISTED}" = 1 ]; then
  ui_ok "The identity already existed, so it has replicated; no wait needed"
else
  ui_wait "Waiting for Entra ID to replicate the new identity" "${ALETHIA_AZURE_PROPAGATION_WAIT:-15}" \
    "A role assignment made before every Entra ID replica knows the identity can fail, so this waits a moment."
fi

ui_step "Role assignment (may grant only the templates' least-privilege roles)"
# ABAC condition: the identity may create/delete role assignments ONLY for the built-in, least-privilege
# roles the Alethia project templates actually assign — and nothing else. Owner / Contributor / User
# Access Administrator are deliberately NOT in this set, so there is no self-escalation path.
#   - DNS Zone Contributor (external-dns)                       — workload-identity.tf
#   - Key Vault Secrets User (external-secrets workload id)     — workload-identity.tf
#   - Key Vault Secrets Officer (provisioner seeds secrets)     — modules/key-vault
#   - Azure Kubernetes Service RBAC Cluster Admin               — modules/aks
#   - Key Vault Crypto Officer (provisioner creates the KMS key) — secrets-encryption.tf
#   - Key Vault Crypto User (AKS identity wraps/unwraps)        — secrets-encryption.tf
# (A real apply proved the DNS-only condition too narrow: KV/AKS assignments 403'd — see #776.)
# The two crypto roles were added to main.tf by #2262 but never here, so every deploy through a
# connection made with THIS script 403'd on KMS etcd encryption, which is on by default. The set is
# now generated from infra/connector/azure/permissions.json into this script and main.tf alike.
# >>> generated:azure-assignable-roles — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
# DNS Zone Contributor (external-dns)
DNS_ZONE_CONTRIB="befefa01-2a29-4197-83a8-272ff33ce314"
# Key Vault Secrets User (external-secrets workload id)
KV_SECRETS_USER="4633458b-17de-408a-b874-0445c86b69e6"
# Key Vault Secrets Officer (provisioner seeds secrets)
KV_SECRETS_OFFICER="b86a8fe4-44ce-4948-aee5-eccb2c155cd7"
# Azure Kubernetes Service RBAC Cluster Admin
AKS_RBAC_ADMIN="b1ff04bb-8a4e-4dc4-8eb5-8693973ce19b"
# Key Vault Crypto Officer (provisioner creates the KMS key)
KV_CRYPTO_OFFICER="14b46e9e-c2b7-41b4-b07b-48a6ebf60603"
# Key Vault Crypto User (AKS identity wraps/unwraps)
KV_CRYPTO_USER="12338af0-0e69-4776-bea7-57ae8d297424"
ASSIGNABLE_ROLES="${DNS_ZONE_CONTRIB}, ${KV_SECRETS_USER}, ${KV_SECRETS_OFFICER}, ${AKS_RBAC_ADMIN}, ${KV_CRYPTO_OFFICER}, ${KV_CRYPTO_USER}"
# <<< generated:azure-assignable-roles
CONDITION="((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${ASSIGNABLE_ROLES}})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${ASSIGNABLE_ROLES}}))"
UI_HINT="Assigning a role needs Owner or User Access Administrator on ${ROLE_SCOPE}. If the identity is brand new, run the same command again in a minute."
ui_run "Assignment on ${ROLE_SCOPE}, with the no-escalation condition" assign_provisioner_role

if [ -n "${SCOPE_RG}" ]; then
  ui_step "Confining the identity to ${SCOPE_RG}"
  # Re-using an identity from a subscription-scoped setup leaves its subscription-wide Provisioner
  # assignment in place, and the connection is then not confined at all. Alethia's own Provisioner
  # roles outside the group are removed here; anything else is named, and Alethia refuses plans on
  # this connection until it is gone. Kept: the read-only catalog role, and Reader on the identity.
  REMOVED=""
  FOREIGN=""
  UI_HINT="Removing a role assignment needs Owner or User Access Administrator where it was made."
  ui_run "Role assignments outside ${SCOPE_RG}" confine_identity
  while IFS= read -r line; do
    [ -n "${line}" ] && ui_detail "Removed ${line}"
  done <<< "${REMOVED}"
  if [ -n "${FOREIGN}" ]; then
    ui_warn "The identity also holds these assignments outside ${SCOPE_RG}. Alethia refuses plans and deploys" \
      "on this connection until they are removed (or until you connect with the subscription scope):"
    while IFS= read -r f; do
      [ -z "${f}" ] && continue
      echo "        ${f%%|*}" >&2
      echo "          az role assignment delete --ids ${f##*|}" >&2
    done <<< "${FOREIGN}"
  else
    ui_detail "Confined: no role assignment outside ${SCOPE_RG} but the read-only catalog role."
  fi
fi

if [ -n "${SCOPE_RG}" ] && [ "${CATALOG_READER}" != "0" ]; then
  ui_step "Read-only catalog role on the subscription (regions, sizes, quotas, versions)"
  # Reads of Azure's CATALOG only — no action here lists, reads or changes a resource, so nothing
  # another team created is visible through it. Optional: without it the console offers only what it
  # can see. Needs rights on the subscription; a failure here is reported and the setup goes on.
  CATALOG_NAME="${CATALOG_READER_BASE_NAME} (${SUBSCRIPTION_ID:0:8})"
  CATALOG_JSON="${UI_TMP}/catalog.json"
  cat > "${CATALOG_JSON}" <<JSON
{
  "Name": "${CATALOG_NAME}",
  "Description": "${CATALOG_READER_DESCRIPTION}",
  "Actions": [${CATALOG_READER_ACTIONS}],
  "DataActions": [],
  "NotActions": [],
  "NotDataActions": [],
  "AssignableScopes": ["/subscriptions/${SUBSCRIPTION_ID}"]
}
JSON
  if ! ui_try "Catalog reader on the subscription" assign_catalog_reader; then
    ui_warn "Could not create or assign '${CATALOG_NAME}' on the subscription (it needs Owner or User Access" \
      "Administrator there). The connection still works; the console offers only the regions and sizes it can see."
  fi
fi

ui_step "Locking the identity so nothing can change its trust"
UI_HINT="Creating a lock needs Owner (Microsoft.Authorization/locks/*) on ${RG_NAME}."
if [ "${LOCK_IDENTITY}" != "0" ]; then LOCK_LABEL="Reader on itself, then ReadOnly lock ${LOCK_NAME}"; else LOCK_LABEL="Reader on itself, so Alethia can see the identity"; fi
ui_run "${LOCK_LABEL}" lock_identity
if [ "${LOCK_IDENTITY}" != "0" ]; then
  ui_detail "A re-run of this script lifts the lock and restores it."
else
  ui_warn "ALETHIA_AZURE_LOCK_IDENTITY=0: the identity is not locked. Alethia reports it as able to" \
    "rewrite its own federated credentials."
fi

AZURE_PAIR_VALUES="$(printf '"cloud":"azure","subscriptionId":%s,"tenantId":%s,"clientId":%s' "$(ui_json_str "${SUBSCRIPTION_ID}")" "$(ui_json_str "${TENANT_ID}")" "$(ui_json_str "${CLIENT_ID}")")"
if [ -n "${SCOPE_RG}" ]; then AZURE_PAIR_VALUES="${AZURE_PAIR_VALUES},\"resourceGroup\":$(ui_json_str "${SCOPE_RG}")"; fi
ui_pair_send "${ISSUER_URL}" "${SUBJECT#alethia:connector:org:}" "${AZURE_PAIR_VALUES}"

ui_done "Azure is ready for Alethia"
echo "Copy these values into the Alethia dashboard:"
echo ""
echo "  Tenant ID:       ${TENANT_ID}"
echo "  Subscription ID: ${SUBSCRIPTION_ID}"
echo "  Client ID:       ${CLIENT_ID}"
if [ -n "${SCOPE_RG}" ]; then
  echo "  Resource group:  ${SCOPE_RG}"
fi
echo ""
if [ "${UI_PAIRED:-0}" = 1 ]; then
  printf '%sNext:%s the Alethia connect sheet has these values. Check the subscription it names, then\n' "${C_BOLD}" "${C_RESET}"
  printf 'Connect. Nothing secret was created: these are public ids.\n'
else
  printf '%sNext:%s in the Alethia connect sheet, select %sPaste all%s (or paste this whole output into any\n' "${C_BOLD}" "${C_RESET}" "${C_BOLD}" "${C_RESET}"
  printf 'field), then Connect. Nothing secret was created: these are public ids.\n'
fi
echo ""
echo "--- START CONFIG (machine-readable, parsed by the Alethia CLI) ---"
echo "tenant_id=${TENANT_ID}"
echo "client_id=${CLIENT_ID}"
echo "subscription_id=${SUBSCRIPTION_ID}"
if [ -n "${SCOPE_RG}" ]; then
  echo "resource_group=${SCOPE_RG}"
fi
echo "--- END CONFIG ---"
}

main "$@"
