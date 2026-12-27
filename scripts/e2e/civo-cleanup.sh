#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# civo-cleanup.sh — the e2e teardown guarantee for ONE Civo run (#10057).
#
#   civo-cleanup.sh <cluster-name>          # sweep, then verify (the always() teardown)
#   VERIFY_ONLY=1 civo-cleanup.sh <name>    # re-list the account, change nothing (#4398)
#   DRY_RUN=1 civo-cleanup.sh <name>        # list what WOULD be deleted, delete + verify nothing
#   civo-cleanup.sh --self-test             # no cloud, no token: a stubbed `curl`
#
# Reads CIVO_TOKEN (the API key) and ALETHIA_E2E_REGION (the Civo region the run provisioned in,
# e.g. FRA1 — authoritative, never defaulted: every Civo list is regional, so a wrong region lists
# nothing and would verify an account it never looked at).
#
# ── SCOPE: ONE NAME, MATCHED EXACTLY ────────────────────────────────────────────────────────────
#
# infra/templates/project/civo names everything a run creates after `<project>-<env>`:
#
#   civo_kubernetes_cluster   name  = <project>-<env>
#   civo_network              label = <project>-<env>
#   civo_firewall             name  = <project>-<env>
#   civo_object_store         name  = <project>-<env>-<bucket>
#   civo_object_store_credential name = <project>-<env>-objects
#
# and the e2e env is `<run_id>-<attempt>`, unique per run. So the scope is that one name, matched
# EXACTLY (object stores by its `<name>-` prefix), and a name that does not end in
# `-<digits>-<digits>` is refused before any call: that is what keeps a typo, an empty variable or a
# customer cluster name from ever being swept.
#
# Two kinds are created by the CLUSTER rather than by tofu, and carry no name of ours:
#
#   · load balancers (the cloud controller's, for a Service of type LoadBalancer) — scoped by the
#     cluster id they report. Civo deletes them with the cluster; they are still listed and
#     verified, because "the cloud does it" is a claim this script is here to check.
#   · volumes (a PersistentVolumeClaim's) — scoped by the cluster id, or by the run's own network
#     id once the cluster is gone and the volume's cluster_id reads null. Civo does NOT delete them
#     with the cluster, and an attached one blocks the network delete (measured on the floor proof
#     of 2026-12-27; README "Teardown").
#
# ── ORDER ───────────────────────────────────────────────────────────────────────────────────────
#
#   cluster → (wait until gone) → volumes → firewall → network → object stores → credential
#
# A firewall in use by a cluster and a network with anything attached both refuse to delete, so
# the cluster has to be gone first.
#
# ── EXIT CODES (scripts/e2e/lib/sweep-probe.sh) ─────────────────────────────────────────────────
#
#   0 clean · 1 a leak (something of this run still listed) · 2 refused (bad scope/usage)
#   4 UNVERIFIABLE (a list call did not answer, or no token — nothing proves the account is empty)
#
# The token never appears on a command line: curl reads its Authorization header from stdin
# (`-K -`), so it is not in the process table and not in an xtrace of this script.
set -euo pipefail

E2E_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib"
# shellcheck source-path=SCRIPTDIR source=lib/sweep-probe.sh
. "${E2E_LIB_DIR}/sweep-probe.sh"

CIVO_API="${CIVO_API:-https://api.civo.com}"
DRY_RUN="${DRY_RUN:-0}"
VERIFY_ONLY="${VERIFY_ONLY:-0}"
# How long to wait for a deleted cluster to leave the listing before moving on. Measured on the
# floor proof: ~30-60s. A cluster still listed after this is reported by the verification.
CLUSTER_GONE_TIMEOUT="${CLUSTER_GONE_TIMEOUT:-600}"
POLL_SECONDS="${POLL_SECONDS:-10}"

# civo_curl <method> <path> — one authenticated call. Prints the body; exits non-zero on a
# transport error or an HTTP status >= 400 (curl -f), with curl's message on stderr.
civo_curl() {
	local method="$1" path="$2" sep="?"
	case "$path" in *\?*) sep="&" ;; esac
	printf 'header = "Authorization: Bearer %s"\n' "${CIVO_TOKEN:-}" |
		curl -sS -f --max-time 30 -K - -X "$method" "${CIVO_API}${path}${sep}region=${REGION}"
}

# civo_items — normalise a Civo list answer to a JSON array. Some endpoints return an array, the
# paginated ones an object with `items`.
civo_items() {
	jq -c 'if type == "array" then . else (.items // []) end'
}

# civo_list <type> <path> — a LIST call through the probe contract: an unanswered call is recorded
# UNVERIFIABLE (and returns non-zero), never read as "nothing there".
civo_list() {
	local out
	out="$(probe_run "$1" civo_curl GET "$2")" || return 1
	printf '%s' "$out" | civo_items
}

# civo_delete <kind> <id> — delete one resource. A 404 means it is already gone. Never fails the
# sweep: whatever survives is what the verification reports.
civo_delete() {
	local kind="$1" path="$2" err
	if [ "$DRY_RUN" = "1" ]; then
		echo "  would delete ${kind} ${path}"
		return 0
	fi
	if err="$(civo_curl DELETE "$path" 2>&1 >/dev/null)"; then
		echo "  ✓ deleted ${kind} ${path}"
	elif printf '%s' "$err" | grep -q 'error: 404'; then
		echo "  · ${kind} ${path} already gone"
	else
		echo "::warning::civo: deleting ${kind} ${path} failed — $(printf '%s' "$err" | head -c 200)" >&2
	fi
	return 0
}

# The run's handles, resolved by discover().
CLUSTER_ID=""
NETWORK_ID=""

# discover — resolve this run's cluster id and network id. Read-only.
discover() {
	local clusters networks
	clusters="$(civo_list clusters "/v2/kubernetes/clusters?per_page=200")" || clusters="[]"
	CLUSTER_ID="$(printf '%s' "$clusters" | jq -r --arg n "$NAME" '[.[] | select(.name == $n) | .id] | first // ""')"
	networks="$(civo_list networks "/v2/networks")" || networks="[]"
	NETWORK_ID="$(printf '%s' "$networks" | jq -r --arg n "$NAME" '[.[] | select(.label == $n and (.default | not)) | .id] | first // ""')"
	echo "  cluster ${CLUSTER_ID:-(none listed)} · network ${NETWORK_ID:-(none listed)}"
}

# volumes_of_run — the run's volumes as `<id>\t<name>\t<status>` lines: attached to its cluster, or
# on its own network. A volume on any other network, or of any other cluster, never matches.
volumes_of_run() {
	local vols
	vols="$(civo_list volumes "/v2/volumes")" || return 1
	printf '%s' "$vols" | jq -r --arg c "$CLUSTER_ID" --arg n "$NETWORK_ID" \
		'.[] | select(($c != "" and .cluster_id == $c) or ($n != "" and .network_id == $n)) | [.id, .name, .status] | @tsv'
}

# sweep — delete this run's resources in dependency order.
sweep() {
	local waited=0 still vols id rest
	if [ -n "$CLUSTER_ID" ]; then
		civo_delete cluster "/v2/kubernetes/clusters/${CLUSTER_ID}"
		if [ "$DRY_RUN" != "1" ]; then
			while :; do
				still="$(civo_curl GET "/v2/kubernetes/clusters?per_page=200" 2>/dev/null | civo_items | jq -r --arg id "$CLUSTER_ID" '[.[] | select(.id == $id)] | length' 2>/dev/null || echo 1)"
				[ "$still" = "0" ] && break
				[ "$waited" -ge "$CLUSTER_GONE_TIMEOUT" ] && {
					echo "::warning::civo: cluster ${CLUSTER_ID} still listed after ${CLUSTER_GONE_TIMEOUT}s — continuing; the verification will report it." >&2
					break
				}
				sleep "$POLL_SECONDS"
				waited=$((waited + POLL_SECONDS))
			done
		fi
	fi
	# Volumes detach a little after the cluster goes; one more look after a short wait catches them.
	for _ in 1 2 3; do
		vols="$(volumes_of_run 2>/dev/null)" || vols=""
		[ -z "$vols" ] && break
		while IFS=$'\t' read -r id rest; do
			[ -n "$id" ] && civo_delete volume "/v2/volumes/${id}"
		done <<<"$vols"
		[ "$DRY_RUN" = "1" ] && break
		sleep "$POLL_SECONDS"
	done
	local fws stores creds
	fws="$(civo_curl GET "/v2/firewalls" 2>/dev/null | civo_items | jq -r --arg n "$NAME" '.[] | select(.name == $n) | .id' 2>/dev/null)" || fws=""
	for id in $fws; do civo_delete firewall "/v2/firewalls/${id}"; done
	[ -n "$NETWORK_ID" ] && civo_delete network "/v2/networks/${NETWORK_ID}"
	stores="$(civo_curl GET "/v2/objectstores?per_page=200" 2>/dev/null | civo_items | jq -r --arg p "${NAME}-" '.[] | select(.name | startswith($p)) | .id' 2>/dev/null)" || stores=""
	for id in $stores; do civo_delete objectstore "/v2/objectstores/${id}"; done
	creds="$(civo_curl GET "/v2/objectstore/credentials?per_page=200" 2>/dev/null | civo_items | jq -r --arg n "${NAME}-objects" '.[] | select(.name == $n) | .id' 2>/dev/null)" || creds=""
	for id in $creds; do civo_delete objectstore-credential "/v2/objectstore/credentials/${id}"; done
	return 0
}

# verify_swept — re-list every kind; return 1 when anything of this run is still there.
verify_swept() {
	local leaked="" out
	note() { leaked="${leaked}${1} "; }
	if out="$(civo_list clusters "/v2/kubernetes/clusters?per_page=200")"; then
		[ "$(printf '%s' "$out" | jq --arg n "$NAME" '[.[] | select(.name == $n)] | length')" = "0" ] || note "cluster(${NAME})"
	fi
	if out="$(civo_list loadbalancers "/v2/loadbalancers")"; then
		[ -z "$CLUSTER_ID" ] || [ "$(printf '%s' "$out" | jq --arg c "$CLUSTER_ID" '[.[] | select(.cluster_id == $c)] | length')" = "0" ] || note "loadbalancer(cluster ${CLUSTER_ID})"
	fi
	if out="$(volumes_of_run)"; then
		[ -z "$out" ] || note "volume($(printf '%s' "$out" | cut -f1 | tr '\n' ' ' | sed 's/ $//'))"
	fi
	if out="$(civo_list firewalls "/v2/firewalls")"; then
		[ "$(printf '%s' "$out" | jq --arg n "$NAME" '[.[] | select(.name == $n)] | length')" = "0" ] || note "firewall(${NAME})"
	fi
	if out="$(civo_list networks "/v2/networks")"; then
		[ "$(printf '%s' "$out" | jq --arg n "$NAME" '[.[] | select(.label == $n and (.default | not))] | length')" = "0" ] || note "network(${NAME})"
	fi
	if out="$(civo_list objectstores "/v2/objectstores?per_page=200")"; then
		[ "$(printf '%s' "$out" | jq --arg p "${NAME}-" '[.[] | select(.name | startswith($p))] | length')" = "0" ] || note "objectstore(${NAME}-*)"
	fi
	if out="$(civo_list objectstore-credentials "/v2/objectstore/credentials?per_page=200")"; then
		[ "$(printf '%s' "$out" | jq --arg n "${NAME}-objects" '[.[] | select(.name == $n)] | length')" = "0" ] || note "objectstore-credential(${NAME}-objects)"
	fi
	if [ -n "$leaked" ]; then
		echo "::error::civo cleanup: still listed for ${NAME} in ${REGION}: ${leaked}— these bill until deleted. Delete them in the Civo dashboard or with this script, and tell the maintainer." >&2
		return 1
	fi
	return 0
}

# finalize_verification — 0 clean · 1 leak · 4 unverifiable. A leak outranks "could not check".
finalize_verification() {
	if ! verify_swept; then
		return 1
	fi
	probe_gate civo "${NAME} in ${REGION}" || return 4
	echo "✓ civo cleanup verified complete for ${NAME} in ${REGION} — no billable resources remain$(probe_clean_suffix)"
	return 0
}

# main <name> — validate the scope, then sweep and verify.
main() {
	NAME="${1:-}"
	REGION="${ALETHIA_E2E_REGION:-}"
	if [ "$VERIFY_ONLY" = "1" ] && [ "$DRY_RUN" = "1" ]; then
		echo "::error::VERIFY_ONLY=1 with DRY_RUN=1 — DRY_RUN exits 0 WITHOUT verifying, and this exit status is read as a cloud verdict. Refusing." >&2
		return 2
	fi
	if ! printf '%s' "$NAME" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?-[0-9]+-[0-9]+$'; then
		echo "::error::civo cleanup: refusing to sweep '${NAME}' — the scope must be an e2e cluster name <project>-<run_id>-<attempt>." >&2
		return 2
	fi
	if [ -z "$REGION" ]; then
		echo "::error::civo cleanup: ALETHIA_E2E_REGION is unset — every Civo list is regional, so a guessed region would verify an account this never looked at." >&2
		return 2
	fi
	probe_reset || return 4
	if [ -z "${CIVO_TOKEN:-}" ]; then
		probe_note_unverifiable civo-api "CIVO_TOKEN is unset"
		probe_gate civo "${NAME} in ${REGION}" || return 4
	fi
	echo "→ civo cleanup for ${NAME} in ${REGION}"
	[ "$VERIFY_ONLY" = "1" ] && echo "  (VERIFY_ONLY=1 — re-listing the cloud, sweeping nothing, deleting nothing)"
	[ "$DRY_RUN" = "1" ] && echo "  (DRY_RUN=1 — listing only, deleting nothing)"
	discover
	if [ "$VERIFY_ONLY" != "1" ]; then
		sweep
	fi
	if [ "$DRY_RUN" = "1" ]; then
		echo "✓ civo DRY RUN complete for ${NAME} (nothing deleted, nothing verified)"
		return 0
	fi
	echo "→ verifying nothing billable for ${NAME} survived…"
	finalize_verification
}

# self_test — drive main() against a stubbed curl. No cloud, no token, no network.
self_test() {
	local work fails=0 rc
	work="$(mktemp -d "${TMPDIR:-/tmp}/alethia-civo-cleanup.XXXXXX")"
	trap 'rm -rf "$work"' RETURN
	mkdir -p "$work/bin" "$work/state"
	# The stub answers from files in $STATE: <kind>.json per list, `fail-<kind>` makes that list fail,
	# and every call is logged as "<METHOD> <path>". A DELETE removes the item from its list.
	cat >"$work/bin/curl" <<'STUB'
#!/usr/bin/env bash
method=GET url=""
while [ $# -gt 0 ]; do
	case "$1" in
	-X) method="$2"; shift 2 ;;
	-K | --max-time) shift 2 ;;
	-*) shift ;;
	*) url="$1"; shift ;;
	esac
done
cat >/dev/null
path="${url#*://*/}"; path="/${path%%\?*}"
echo "$method $path" >>"$STATE/calls"
kind_of() {
	case "$1" in
	/v2/kubernetes/clusters*) echo clusters ;; /v2/networks*) echo networks ;;
	/v2/firewalls*) echo firewalls ;; /v2/volumes*) echo volumes ;;
	/v2/loadbalancers*) echo loadbalancers ;; /v2/objectstores*) echo objectstores ;;
	/v2/objectstore/credentials*) echo credentials ;;
	esac
}
k="$(kind_of "$path")"
if [ -e "$STATE/fail-$k" ]; then echo "curl: (22) The requested URL returned error: 500" >&2; exit 22; fi
f="$STATE/$k.json"; [ -f "$f" ] || echo '[]' >"$f"
if [ "$method" = DELETE ]; then
	id="${path##*/}"
	jq -c --arg id "$id" '[(if type == "array" then . else .items end)[] | select(.id != $id)]' "$f" >"$f.tmp" && mv "$f.tmp" "$f"
	exit 0
fi
cat "$f"
STUB
	chmod +x "$work/bin/curl"

	seed() {
		rm -f "$work/state/"*
		cat >"$work/state/clusters.json" <<'J'
{"page":1,"items":[{"id":"c-run","name":"alethia-nl-42-1"},{"id":"c-other","name":"alethia-nl-43-1"}]}
J
		echo '[{"id":"n-run","label":"alethia-nl-42-1","default":false},{"id":"n-def","label":"default","default":true},{"id":"n-other","label":"alethia-nl-43-1","default":false}]' >"$work/state/networks.json"
		echo '[{"id":"f-run","name":"alethia-nl-42-1"},{"id":"f-other","name":"alethia-nl-43-1"}]' >"$work/state/firewalls.json"
		echo '[{"id":"v-run","name":"pvc-1","cluster_id":"c-run","network_id":"n-run","status":"attached"},{"id":"v-orphan","name":"pvc-2","cluster_id":null,"network_id":"n-run","status":"available"},{"id":"v-other","name":"pvc-3","cluster_id":"c-other","network_id":"n-other","status":"attached"}]' >"$work/state/volumes.json"
		echo '[{"id":"o-run","name":"alethia-nl-42-1-assets"},{"id":"o-other","name":"alethia-nl-43-1-assets"}]' >"$work/state/objectstores.json"
		echo '[{"id":"k-run","name":"alethia-nl-42-1-objects"},{"id":"k-other","name":"alethia-nl-43-1-objects"}]' >"$work/state/credentials.json"
	}
	run() {
		(
			export PATH="$work/bin:$PATH" STATE="$work/state" CIVO_TOKEN="${TOKEN-test}" ALETHIA_E2E_REGION="${REGION_IN-FRA1}"
			export POLL_SECONDS=0 CLUSTER_GONE_TIMEOUT=0 PROBE_RETRY_DELAY=0 PROBE_RETRIES=1
			# A fresh ledger per case: read by the sweep-probe.sh functions main() calls.
			# shellcheck disable=SC2034
			PROBE_LEDGER="" PROBE_ERR_DIR="" PROBE_UNATTRIB_LEDGER="" PROBE_FINDINGS_LEDGER=""
			main "$@"
		) >"$work/out" 2>&1
	}
	ok() { echo "  ✓ $1"; }
	bad() { echo "  ✗ $1" >&2; sed 's/^/      /' "$work/out" >&2; fails=$((fails + 1)); }
	deleted() { grep -c '^DELETE' "$work/state/calls" 2>/dev/null || true; }

	echo "civo-cleanup self-test"
	seed
	rc=0; run "alethia-nl-42-1" || rc=$?
	if [ "$rc" -eq 0 ] && grep -q 'DELETE /v2/kubernetes/clusters/c-run' "$work/state/calls" &&
		grep -q 'DELETE /v2/volumes/v-run' "$work/state/calls" && grep -q 'DELETE /v2/volumes/v-orphan' "$work/state/calls" &&
		grep -q 'DELETE /v2/firewalls/f-run' "$work/state/calls" && grep -q 'DELETE /v2/networks/n-run' "$work/state/calls" &&
		grep -q 'DELETE /v2/objectstores/o-run' "$work/state/calls" && grep -q 'DELETE /v2/objectstore/credentials/k-run' "$work/state/calls"; then
		ok "a sweep deletes the run's cluster, both of its volumes, firewall, network, object store and credential, and exits 0"
	else bad "a full sweep (rc=$rc)"; fi
	if ! grep -Eq 'DELETE .*(c-other|n-other|n-def|f-other|v-other|o-other|k-other)' "$work/state/calls"; then
		ok "nothing of another run, and not the default network, is touched"
	else bad "a foreign resource was deleted"; fi
	if [ "$(grep -n 'DELETE /v2/kubernetes/clusters/c-run' "$work/state/calls" | cut -d: -f1)" -lt "$(grep -n 'DELETE /v2/networks/n-run' "$work/state/calls" | cut -d: -f1)" ]; then
		ok "the cluster goes before the network"
	else bad "delete order"; fi

	seed
	rc=0; VERIFY_ONLY=1 run "alethia-nl-42-1" || rc=$?
	if [ "$rc" -eq 1 ] && [ "$(deleted)" = "0" ] && grep -q 'GET /v2/volumes' "$work/state/calls"; then
		ok "VERIFY_ONLY=1 lists, deletes nothing, and reports the standing run as a leak (exit 1)"
	else bad "VERIFY_ONLY (rc=$rc, deletes=$(deleted))"; fi

	seed
	rc=0; DRY_RUN=1 run "alethia-nl-42-1" || rc=$?
	if [ "$rc" -eq 0 ] && [ "$(deleted)" = "0" ]; then ok "DRY_RUN=1 deletes nothing"; else bad "DRY_RUN (rc=$rc)"; fi

	seed
	touch "$work/state/fail-volumes"
	rc=0; VERIFY_ONLY=1 run "alethia-nl-43-9" || rc=$?
	if [ "$rc" -eq 4 ]; then ok "a list that does not answer is UNVERIFIABLE (exit 4), never clean"; else bad "unanswered list (rc=$rc)"; fi

	seed
	rc=0; VERIFY_ONLY=1 run "alethia-nl-43-9" || rc=$?
	if [ "$rc" -eq 0 ]; then ok "an account with nothing of this run verifies clean (exit 0)"; else bad "clean account (rc=$rc)"; fi

	seed
	rc=0; TOKEN="" run "alethia-nl-42-1" || rc=$?
	if [ "$rc" -eq 4 ] && [ ! -s "$work/state/calls" ]; then ok "no CIVO_TOKEN is UNVERIFIABLE (exit 4) and calls nothing"; else bad "no token (rc=$rc)"; fi

	for bad_name in "" "prod-cluster" "alethia-nl-42" "*-42-1"; do
		seed
		rc=0; run "$bad_name" || rc=$?
		if [ "$rc" -eq 2 ] && [ ! -s "$work/state/calls" ]; then ok "the scope '${bad_name}' is refused before any call"; else bad "scope '${bad_name}' (rc=$rc)"; fi
	done

	seed
	rc=0; REGION_IN="" run "alethia-nl-42-1" || rc=$?
	if [ "$rc" -eq 2 ]; then ok "no region is refused"; else bad "no region (rc=$rc)"; fi

	seed
	rc=0; VERIFY_ONLY=1 DRY_RUN=1 run "alethia-nl-42-1" || rc=$?
	if [ "$rc" -eq 2 ]; then ok "VERIFY_ONLY with DRY_RUN is refused"; else bad "VERIFY_ONLY+DRY_RUN (rc=$rc)"; fi

	if [ "$fails" -ne 0 ]; then
		echo "civo-cleanup self-test: ${fails} FAILED" >&2
		return 1
	fi
	echo "civo-cleanup self-test: all passed"
}

if [ "${1:-}" = "--self-test" ]; then
	self_test
	exit $?
fi
rc=0
main "$@" || rc=$?
exit "$rc"
