# shellcheck shell=bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Helpers shared by the self-host install CI legs (scripts/ci/selfhost-*.sh, run by
# .github/workflows/selfhost-*.yml). Sourced, never executed. CI only: every caller runs on a
# throwaway GitHub-hosted runner and uses sudo docker; none of it is meant for a workstation.
#
# Nothing here prints a secret value. A value read from an instance's .env is returned on stdout to
# a caller that stores it; mask_instance_secrets registers every instance secret with the Actions
# log masker before anything could echo one.

SELFHOST_PROJECT="${COMPOSE_PROJECT_NAME:-alethia}"

ci_log() { printf '\n\033[1m── %s\033[0m\n' "$*"; }
ci_pass() { printf '\033[32m✓\033[0m %s\n' "$*"; }
ci_fail() {
	printf '\033[31m✗ %s\033[0m\n' "$*" >&2
	[ -z "${GITHUB_ACTIONS:-}" ] || printf '::error::%s\n' "$*"
	exit 1
}

# env_value DIR KEY — KEY's value in DIR/.env (the instance's env file, root-owned), on stdout for a
# caller that stores it. Run mask_instance_secrets first when KEY may be a secret.
env_value() {
	sudo sed -n "s/^$2=//p" "$1/.env" | tail -n 1
}

# mask_instance_secrets DIR — register every manifest secret DIR/.env holds as a masked value, so
# the Actions log shows *** wherever one would appear (diagnostics included). Writes the workflow
# commands to stdout, which is where the runner reads them; a no-op outside Actions.
mask_instance_secrets() {
	[ -n "${GITHUB_ACTIONS:-}" ] || return 0
	sudo test -f "$1/.env" || return 0
	local name v
	while read -r name; do
		v="$(env_value "$1" "$name")"
		[ -z "$v" ] || printf '::add-mask::%s\n' "$v"
	done < <(awk '$1 == "secret" { print $2 }' "$1/deploy/selfhost/secrets.manifest")
}

# svc_container SERVICE — the id of SERVICE's container in the project (empty when there is none).
svc_container() {
	sudo docker ps -aq \
		--filter "label=com.docker.compose.project=$SELFHOST_PROJECT" \
		--filter "label=com.docker.compose.service=$1" | head -n 1
}

# psql_query DIR SQL — run SQL in the instance's application database and print the bare result.
psql_query() {
	local user db pg
	user="$(env_value "$1" ALETHIA_DB_USER)"
	db="$(env_value "$1" ALETHIA_DB_NAME)"
	pg="$(svc_container postgres)"
	[ -n "$pg" ] || ci_fail "no postgres container in project $SELFHOST_PROJECT"
	sudo docker exec -i "$pg" psql -v ON_ERROR_STOP=1 -X -q -tA -U "${user:-alethia}" -d "${db:-alethia}" -c "$2"
}

# s3 DIR ARGS… — the AWS CLI against the instance's bundled object store, inside its network
# namespace (the store is not published to the host). The keys travel as environment variables.
S3_CLI_IMAGE="amazon/aws-cli:2.38.5"
s3() {
	local dir="$1"
	shift
	local sw
	sw="$(svc_container seaweedfs)"
	[ -n "$sw" ] || ci_fail "no seaweedfs container in project $SELFHOST_PROJECT"
	AWS_ACCESS_KEY_ID="$(env_value "$dir" ALETHIA_STORAGE_ACCESS_KEY_ID)" \
		AWS_SECRET_ACCESS_KEY="$(env_value "$dir" ALETHIA_STORAGE_SECRET_ACCESS_KEY)" \
		sudo --preserve-env=AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY docker run --rm -i \
		--network "container:$sw" \
		-e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION=us-east-1 \
		"$S3_CLI_IMAGE" --endpoint-url http://localhost:8333 "$@"
}

# dump_diagnostics — the state of the project's containers and the tail of each one's log, for a
# failed leg. Logs of a throwaway CI instance; the instance's .env is never printed.
dump_diagnostics() {
	ci_log "diagnostics: containers"
	sudo docker ps -a --filter "label=com.docker.compose.project=$SELFHOST_PROJECT" \
		--format 'table {{.Names}}\t{{.Image}}\t{{.Status}}' || true
	local id
	for id in $(sudo docker ps -aq --filter "label=com.docker.compose.project=$SELFHOST_PROJECT"); do
		ci_log "diagnostics: $(sudo docker inspect -f '{{.Name}}' "$id") (last 80 lines)"
		sudo docker logs --tail 80 "$id" 2>&1 || true
	done
}

# diagnostics_on_failure — an EXIT trap: dump the diagnostics when the script is exiting non-zero.
diagnostics_on_failure() {
	local rc=$?
	[ "$rc" -eq 0 ] || dump_diagnostics
	return "$rc"
}
