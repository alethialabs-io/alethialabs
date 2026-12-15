#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Which certificate the self-host ingress asks for. Two halves, both free and hermetic:
#
#   1. deploy/selfhost/origin.sh's tls_mode_for, which install.sh uses to turn DOMAIN into
#      ALETHIA_TLS_MODE: `public-ip` for a public IPv4 address only, `auto` for everything else.
#   2. The real deploy/selfhost/Caddyfile, adapted to JSON by the Caddy image the stack runs
#      (`caddy adapt` reads the file and contacts no CA):
#        · public-ip: the IP site's automation policy has exactly one issuer, ACME, with the
#          `shortlived` profile — the only one under which Let's Encrypt issues for an IP address —
#          and a handshake without SNI (every client of https://<ip>) defaults to the IP;
#        · auto, a domain: no policy for the site sets a profile (Caddy's default issuers, unchanged);
#        · ALETHIA_TLS_MODE unset: the file still adapts (the Caddyfile's own `auto` default);
#        · an unknown or empty mode: Caddy refuses the file rather than fall through.
#      And that image's Caddy is at least 2.10.1, the first release whose certmagic (v0.24.0) lets
#      Let's Encrypt issue for an IP address.
#
# What this cannot show: that Let's Encrypt issues. That needs a public address with 80/443 open,
# which is the Hetzner L3 leg (.github/workflows/selfhost-nightly.yml, selfhost-public-origin.sh).
# Run by .github/workflows/selfhost-static.yml.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CADDYFILE="${ROOT}/deploy/selfhost/Caddyfile"
# The image docker-compose.yml runs.
IMAGE="caddy:2-alpine"
IP="198.51.100.7" # adapt never contacts a CA, so a documentation address is enough here

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1" >&2
	failures=$((failures + 1))
}

# ── 1. tls_mode_for ──────────────────────────────────────────────────────────────────────────────
# shellcheck source=deploy/selfhost/origin.sh
. "${ROOT}/deploy/selfhost/origin.sh"
mode_case() {
	local got
	got="$(tls_mode_for "$1")"
	if [ "$got" = "$2" ]; then pass "tls_mode_for '$1' = $2"; else fail "tls_mode_for '$1' = '$got', want $2"; fi
}
for d in 95.217.1.10 1.1.1.1 8.8.8.8 100.63.0.1 100.128.0.1 172.15.0.1 172.32.0.1 192.169.0.1 223.255.255.255; do
	mode_case "$d" public-ip
done
for d in '' alethia.example.com 10.0.0.5 100.64.0.1 100.127.255.255 127.0.0.1 169.254.1.1 172.16.0.1 \
	172.31.255.255 192.168.1.1 192.0.0.8 192.0.2.1 198.18.0.1 198.51.100.7 203.0.113.7 224.0.0.1 \
	255.255.255.255 0.1.2.3 256.1.1.1 1.2.3 1.2.3.4.5 01.2.3.4 1..2.3 1.2.3.4. '2001:db8::1' '[2001:db8::1]' \
	'1.2.3.4:443'; do
	mode_case "$d" auto
done

# ── 2. the Caddyfile, adapted ────────────────────────────────────────────────────────────────────
docker pull -q "${IMAGE}" >/dev/null

version="$(docker run --rm "${IMAGE}" caddy version | awk '{print $1}')"
if printf '%s\n' "$version" | grep -qE '^v2\.([1-9][1-9]|10\.[1-9]|[2-9][0-9])'; then
	pass "${IMAGE} is Caddy ${version} (>= v2.10.1: Let's Encrypt IP certificates allowed)"
else
	fail "${IMAGE} is Caddy '${version}': IP-address certificates from Let's Encrypt need v2.10.1 or later"
fi

# adapt ENV… — the Caddyfile as JSON on stdout, adapted with the given -e flags; non-zero on refusal.
adapt() {
	docker run --rm -v "${CADDYFILE}:/etc/caddy/Caddyfile:ro" "$@" "${IMAGE}" \
		caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null
}
common=(-e ALETHIA_ACME_EMAIL= -e ALETHIA_TRUSTED_PROXIES=)

if json="$(adapt "${common[@]}" -e "ALETHIA_DOMAIN=${IP}" -e ALETHIA_TLS_MODE=public-ip)"; then
	issuers="$(printf '%s' "$json" | jq -c --arg ip "$IP" \
		'[.apps.tls.automation.policies[]? | select((.subjects // []) | index($ip)) | .issuers[]?]')"
	if [ "$(printf '%s' "$issuers" | jq -r 'length == 1 and .[0].module == "acme" and .[0].profile == "shortlived"')" = true ]; then
		pass "public-ip: ${IP} is ordered from ACME with profile shortlived, and from nothing else"
	else
		fail "public-ip: the policy for ${IP} is not one ACME issuer with profile shortlived: ${issuers}"
	fi
	# A client connecting to an IP address sends no SNI; Caddy must still pick this certificate.
	if [ "$(printf '%s' "$json" | jq -r --arg ip "$IP" '[.apps.http.servers[].tls_connection_policies[]? | select(.default_sni == $ip)] | length > 0')" = true ]; then
		pass "public-ip: a handshake without SNI defaults to ${IP} (default_sni)"
	else
		fail "public-ip: no TLS connection policy has default_sni ${IP}, so a client without SNI gets no certificate"
	fi
	if [ -z "$(printf '%s' "$issuers" | jq -r '.[0].ca // empty')" ]; then
		pass "public-ip: the ACME issuer keeps Caddy's default CA (Let's Encrypt production)"
	else
		fail "public-ip: the ACME issuer names a CA: $(printf '%s' "$issuers" | jq -r '.[0].ca')"
	fi
else
	fail "public-ip: Caddy refused the Caddyfile"
fi

if json="$(adapt "${common[@]}" -e ALETHIA_DOMAIN=alethia.example.com -e ALETHIA_TLS_MODE=auto)"; then
	if [ "$(printf '%s' "$json" | jq '[.apps.tls.automation.policies[]?.issuers[]? | select(.profile != null)] | length')" = 0 ]; then
		pass "auto: a domain keeps Caddy's default issuers (no ACME profile)"
	else
		fail "auto: a policy sets an ACME profile for a domain install"
	fi
else
	fail "auto: Caddy refused the Caddyfile for a domain"
fi

if adapt "${common[@]}" -e ALETHIA_DOMAIN=:80 >/dev/null; then
	pass "ALETHIA_TLS_MODE unset: the Caddyfile adapts (its own auto default)"
else
	fail "ALETHIA_TLS_MODE unset: Caddy refused the Caddyfile"
fi

for bad in bogus ''; do
	if adapt "${common[@]}" -e "ALETHIA_DOMAIN=${IP}" -e "ALETHIA_TLS_MODE=${bad}" >/dev/null; then
		fail "ALETHIA_TLS_MODE='${bad}': Caddy accepted it; it must refuse an unknown mode"
	else
		pass "ALETHIA_TLS_MODE='${bad}': Caddy refuses the file"
	fi
done

[ "$failures" -eq 0 ] || { echo "${failures} check(s) failed" >&2; exit 1; }
echo "all TLS-mode checks passed"
