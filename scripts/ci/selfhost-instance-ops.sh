#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L3 on Hetzner: the few steps of the cluster round trip (selfhost-cluster.sh) that
# need the VM itself rather than the instance's public origin. Runs ON the VM, as root, through
# `selfhost-hcloud-vm.sh run`. CI only.
#
#   selfhost-instance-ops.sh otp <email>              the newest sign-in code the console logged for <email>
#   selfhost-instance-ops.sh creds                    (token on stdin) write the owner-steps file
#   selfhost-instance-ops.sh classify <vm name>       define the `ci` and `ci-vm` classification dimensions
#   selfhost-instance-ops.sh approval <args…>         apps/console/scripts/cli-demo-approval.mts <args…>
#
# Env: ALETHIA_DIR (default /opt/alethia).
#
# otp. With no email provider configured — the state an install is in until the operator sets one —
# the console writes each email it would have sent to its log, a sign-in code included
# (packages/email/src/send.ts, apps/console/lib/email/auth-email.ts). That is the operator's own
# first-sign-in path on a fresh instance, and the one the browser e2e and load-sanity legs read. The
# code is the only thing printed on stdout; the caller masks it before using it.
#
# creds / approval. Two steps of the round trip are a PERSON's in the product, by design, and have no
# API: listing the run's environment on the service token so the deploy runs unattended, and
# approving the destroy (lib/approvals/policy.ts; apps/cli/cmd/approve.go: "the CLI never decides an
# approval"). The e2e cli-demo leg does both with apps/console/scripts/cli-demo-approval.mts, which
# goes through the product's own decideApproval engine with a real session row. This runs the SAME
# script from the release's console-migrate image (the full app with tsx), on the instance's network,
# against its database. `creds` writes the file that script reads ({orgId, ownerId, token}, mode 600),
# taking the org and owner from the token's own row; the token arrives on stdin, never in argv.
#
# classify. The org's classification dimensions are an admin's setup and the CLI only reads them;
# every Hetzner resource the cluster gets then carries alethia_ci=selfhost-l3 and
# alethia_ci-vm=<vm name> (packages/core/cloud/tags.go), next to the template's cluster=<name>.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
CREDS="${RUNNER_TEMP:-/tmp}/selfhost-owner-creds.json"
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

cmd_otp() {
	local email="${1:?usage: otp <email>}" app waited=0 code=""
	[[ "$email" =~ ^[a-z0-9.+-]+@[a-z0-9.-]+$ ]] || ci_fail "otp: not a plain email address: $email"
	app="$(svc_container app)"
	[ -n "$app" ] || ci_fail "otp: no app container in project $SELFHOST_PROJECT"
	while [ -z "$code" ]; do
		code="$(sudo docker logs "$app" 2>&1 | grep -F -- "→ $email" | grep -oE 'sign-in code: [0-9]{6}' | tail -n 1 | grep -oE '[0-9]{6}' || true)"
		[ -n "$code" ] && break
		[ "$waited" -lt 60 ] || ci_fail "otp: no sign-in code for $email in the console log within 60s (is an email provider configured?)"
		sleep 2
		waited=$((waited + 2))
	done
	printf '%s\n' "$code"
}

cmd_creds() {
	local token hash row org owner
	token="$(cat)"
	[ -n "$token" ] || ci_fail "creds: no token on stdin"
	# The row is found by the token's SHA-256 (hex), which is all the console stores
	# (apps/console/lib/cli/service-token.ts hashToken), so nothing of the token is logged or in argv.
	hash="$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)"
	[[ "$hash" =~ ^[0-9a-f]{64}$ ]] || ci_fail "creds: could not hash the token"
	row="$(psql_query "$ALETHIA_DIR" "SELECT organization_id || ' ' || created_by FROM cli_service_tokens WHERE token_hash = '$hash' AND revoked_at IS NULL")"
	read -r org owner <<<"$row"
	[[ "${org:-}" =~ $UUID_RE ]] && [[ "${owner:-}" =~ $UUID_RE ]] || ci_fail "creds: the token on stdin is not a live service token of this instance"
	(umask 077 && jq -n --arg o "$org" --arg w "$owner" --arg t "$token" '{orgId: $o, ownerId: $w, token: $t}' >"$CREDS")
	echo "owner-steps file written for org $org" >&2
}

cmd_classify() {
	local vm="${1:?usage: classify <vm name>}" org owner
	[[ "$vm" =~ ^selfhost-l3-[0-9]+-[0-9]+-[a-z]+$ ]] || ci_fail "classify: not a selfhost-l3 VM name: $vm"
	sudo test -f "$CREDS" || ci_fail "classify: run creds first"
	org="$(sudo jq -r .orgId "$CREDS")"
	owner="$(sudo jq -r .ownerId "$CREDS")"
	[[ "$org" =~ $UUID_RE ]] && [[ "$owner" =~ $UUID_RE ]] || ci_fail "classify: the owner-steps file holds no org"
	psql_query "$ALETHIA_DIR" "
		INSERT INTO classification_dimension (org_id, created_by, key, label, applies_to)
		VALUES ('$org', '$owner', 'ci', 'CI suite', '{project}'), ('$org', '$owner', 'ci-vm', 'CI VM', '{project}')
		ON CONFLICT DO NOTHING;
		INSERT INTO classification_value (org_id, dimension_id, value, label)
		SELECT '$org', d.id, v.value, v.value
		FROM classification_dimension d
		JOIN (VALUES ('ci', 'selfhost-l3'), ('ci-vm', '$vm')) AS v(key, value) ON v.key = d.key
		WHERE d.org_id = '$org'
		ON CONFLICT DO NOTHING;" >/dev/null
	[ "$(psql_query "$ALETHIA_DIR" "SELECT count(*) FROM classification_value v JOIN classification_dimension d ON d.id = v.dimension_id WHERE d.org_id = '$org' AND ((d.key = 'ci' AND v.value = 'selfhost-l3') OR (d.key = 'ci-vm' AND v.value = '$vm'))")" = 2 ] ||
		ci_fail "classify: the ci / ci-vm values are not in the org"
	echo "classification ci=selfhost-l3, ci-vm=$vm defined" >&2
}

cmd_approval() {
	local version pg user db pass app_pass
	sudo test -f "$CREDS" || ci_fail "approval: run creds first"
	mask_instance_secrets "$ALETHIA_DIR"
	version="$(env_value "$ALETHIA_DIR" ALETHIA_VERSION)"
	pg="$(svc_container postgres)"
	[ -n "$pg" ] || ci_fail "approval: no postgres container in project $SELFHOST_PROJECT"
	user="$(env_value "$ALETHIA_DIR" ALETHIA_DB_USER)"
	db="$(env_value "$ALETHIA_DIR" ALETHIA_DB_NAME)"
	pass="$(env_value "$ALETHIA_DIR" ALETHIA_DB_PASSWORD)"
	app_pass="$(env_value "$ALETHIA_DIR" ALETHIA_APP_DB_PASSWORD)"
	# The instance's own .env, then the two database URLs pointed at its postgres over the container's
	# network namespace (the .env's copies name the host's published port, which this overlay closes).
	# The values travel as environment variables of `docker run`, never in its argv. Root inside the
	# container, because the owner-steps file is root's and mode 600.
	#
	# `server-only`. decideApproval reaches modules that `import "server-only"` (lib/authz → lib/enterprise
	# → lib/billing/…). That package is a marker Next.js resolves at build time; it is in no
	# package.json or lockfile here, so the image has no copy and a plain tsx run died with "Cannot find
	# module 'server-only'" (L3 run 49690609645). Outside Next the console aliases it to an empty module
	# (apps/console/vitest.config.ts → tests/integration/server-only-stub.ts); this does the same for
	# the one tsx process, by mounting an empty package where Node resolves it. Nothing in the image
	# changes, and the instance's own containers never see it.
	local stub="${RUNNER_TEMP:-/tmp}/server-only-stub"
	mkdir -p "$stub"
	printf '%s\n' '{"name":"server-only","version":"0.0.0-ci-stub","main":"index.js"}' >"$stub/package.json"
	printf '%s\n' '// Empty: server-only is a Next.js build-time marker (selfhost-instance-ops.sh approval).' >"$stub/index.js"
	ALETHIA_DATABASE_URL="postgres://${user:-alethia}:${pass}@localhost:5432/${db:-alethia}" \
		ALETHIA_APP_DATABASE_URL="postgres://alethia_app:${app_pass}@localhost:5432/${db:-alethia}" \
		sudo --preserve-env=ALETHIA_DATABASE_URL,ALETHIA_APP_DATABASE_URL docker run --rm -i \
		--network "container:$pg" --user 0:0 \
		--env-file "$ALETHIA_DIR/.env" -e ALETHIA_DATABASE_URL -e ALETHIA_APP_DATABASE_URL \
		-v "$CREDS:/tmp/owner-creds.json:ro" \
		-v "$stub:/app/apps/console/node_modules/server-only:ro" \
		--entrypoint node_modules/.bin/tsx \
		"ghcr.io/alethialabs-io/console-migrate:$version" \
		scripts/cli-demo-approval.mts "$@" --creds /tmp/owner-creds.json
}

case "${1:-}" in
	otp) shift; cmd_otp "$@" ;;
	creds) shift; cmd_creds ;;
	classify) shift; cmd_classify "$@" ;;
	approval) shift; cmd_approval "$@" ;;
	*)
		echo "usage: $0 otp <email> | creds | classify <vm name> | approval <args…>" >&2
		exit 64
		;;
esac
