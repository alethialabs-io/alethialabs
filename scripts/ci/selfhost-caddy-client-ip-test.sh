#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Who may supply the client IP the console sees. Runs the real deploy/selfhost/Caddyfile in front of
# an upstream that echoes the `cf-connecting-ip` header it receives, and proves:
#
#   direct mode (ALETHIA_TRUSTED_PROXIES empty, the default)
#     1. a request carrying its own CF-Connecting-IP reaches the app with the CONNECTION's address;
#   tunnel mode (ALETHIA_TRUSTED_PROXIES = the bridge gateway, read exactly as the infra/selfhost
#   bootstrap reads it)
#     2. a request from the host (the host cloudflared's path: the published port, so the bridge
#        gateway) has its CF-Connecting-IP honoured;
#     3. the same request without the header reaches the app with the gateway address;
#     4. a request from another address on the network carrying CF-Connecting-IP is NOT honoured.
#
# Needs Docker and nothing else: no app image, no secret, no network beyond pulling the Caddy image.
# Run by .github/workflows/selfhost-static.yml.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CADDYFILE="${ROOT}/deploy/selfhost/Caddyfile"
# The image docker-compose.yml runs.
IMAGE="caddy:2-alpine"

NAME="alethia-ci-client-ip-$$"
SUBNET="172.31.250.0/24"
GATEWAY="172.31.250.1"
CADDY_IP="172.31.250.10"
APP_IP="172.31.250.20"
OTHER_IP="172.31.250.50"
HOST_PORT="18080"
SUPPLIED="203.0.113.9"

SCRATCH="$(mktemp -d)"
failures=0

cleanup() {
	docker rm -f "${NAME}-caddy" "${NAME}-app" >/dev/null 2>&1 || true
	docker network rm "${NAME}" >/dev/null 2>&1 || true
	rm -rf "${SCRATCH}"
}
trap cleanup EXIT

pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1" >&2
	failures=$((failures + 1))
}

# expect <description> <want> <got>
expect() {
	if [ "$3" = "ip=[$2]" ]; then
		pass "$1 (app saw $2)"
	else
		fail "$1: the app saw '$3', want 'ip=[$2]'"
	fi
}

docker pull -q "${IMAGE}" >/dev/null
docker network create --subnet "${SUBNET}" --gateway "${GATEWAY}" "${NAME}" >/dev/null

# The stand-in console: answers with the cf-connecting-ip header Caddy forwarded, bracketed so an
# empty value is visible.
cat >"${SCRATCH}/Caddyfile.echo" <<'EOF'
:3000 {
	respond "ip=[{header.cf-connecting-ip}]"
}
EOF
docker run -d --name "${NAME}-app" --network "${NAME}" --network-alias app --ip "${APP_IP}" \
	-v "${SCRATCH}/Caddyfile.echo:/etc/caddy/Caddyfile:ro" "${IMAGE}" >/dev/null

# start_caddy <ALETHIA_TRUSTED_PROXIES>: the self-host ingress exactly as the overlay runs it, with
# plain HTTP on :80 (ALETHIA_DOMAIN's empty default) and the port published on the host's loopback.
start_caddy() {
	docker rm -f "${NAME}-caddy" >/dev/null 2>&1 || true
	docker run -d --name "${NAME}-caddy" --network "${NAME}" --ip "${CADDY_IP}" \
		-p "127.0.0.1:${HOST_PORT}:80" \
		-e ALETHIA_DOMAIN=":80" -e ALETHIA_ACME_EMAIL="" -e ALETHIA_TRUSTED_PROXIES="$1" \
		-v "${CADDYFILE}:/etc/caddy/Caddyfile:ro" "${IMAGE}" >/dev/null
	local waited=0
	until curl -fsS -o /dev/null "http://127.0.0.1:${HOST_PORT}/" 2>/dev/null; do
		waited=$((waited + 1))
		if [ "${waited}" -ge 30 ]; then
			docker logs "${NAME}-caddy" >&2 || true
			printf 'FAIL Caddy did not answer within 30 s with ALETHIA_TRUSTED_PROXIES=%s\n' "$1" >&2
			exit 1
		fi
		sleep 1
	done
}

# from_host [header]: a request through the published port, the path the host cloudflared takes.
from_host() {
	if [ "$#" -gt 0 ]; then
		curl -fsS -H "CF-Connecting-IP: $1" "http://127.0.0.1:${HOST_PORT}/"
	else
		curl -fsS "http://127.0.0.1:${HOST_PORT}/"
	fi
}

# from_other <header>: a request from another address on the compose network.
from_other() {
	docker run --rm --network "${NAME}" --ip "${OTHER_IP}" --entrypoint wget "${IMAGE}" \
		-qO- --header "CF-Connecting-IP: $1" "http://${CADDY_IP}/"
}

printf '== direct mode: no trusted proxy\n'
start_caddy ""
expect "direct: a supplied CF-Connecting-IP from the host is overwritten" "${GATEWAY}" "$(from_host "${SUPPLIED}")"
expect "direct: a supplied CF-Connecting-IP from the network is overwritten" "${OTHER_IP}" "$(from_other "${SUPPLIED}")"

printf '== tunnel mode: trust the bridge gateway, read as infra/selfhost bootstrap reads it\n'
trusted=""
for gateway in $(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}' "${NAME}-caddy"); do
	trusted="${trusted:+${trusted} }${gateway}/32"
done
if [ "${trusted}" = "${GATEWAY}/32" ]; then
	pass "the bootstrap's read of the bridge gateway gives exactly ${GATEWAY}/32"
else
	fail "the bootstrap's read of the bridge gateway gave '${trusted}', want '${GATEWAY}/32'"
fi
start_caddy "${trusted}"
expect "tunnel: CF-Connecting-IP from the gateway is honoured" "${SUPPLIED}" "$(from_host "${SUPPLIED}")"
expect "tunnel: without the header the gateway's own address is used" "${GATEWAY}" "$(from_host)"
expect "tunnel: CF-Connecting-IP from any other address is overwritten" "${OTHER_IP}" "$(from_other "${SUPPLIED}")"

if [ "${failures}" -gt 0 ]; then
	printf '%d client-IP check(s) failed\n' "${failures}" >&2
	exit 1
fi
printf 'all client-IP checks passed\n'
