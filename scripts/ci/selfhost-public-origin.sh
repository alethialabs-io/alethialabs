#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L3 on Hetzner: the instance's public origin, seen from OUTSIDE the VM (this runs on
# the GitHub runner, not over SSH). Used by .github/workflows/selfhost-nightly.yml.
#
#   scripts/ci/selfhost-public-origin.sh <ipv4>
#
# Proves, within ORIGIN_TIMEOUT seconds (default 300; Caddy orders the certificate when it starts):
#   1. https://<ipv4>/api/health answers 200 through curl's DEFAULT trust store, with no -k: the
#      certificate chains to a public root and covers the address. A staging or Caddy-local
#      certificate fails here.
#   2. The certificate is the one the leg is about: an IP-address SAN for <ipv4>, issued by Let's
#      Encrypt production (the issuer's organisation is "Let's Encrypt"; staging's intermediates say
#      "(STAGING)"), and valid for at most 7 days — the `shortlived` profile's ~160 hours, the only
#      profile under which Let's Encrypt issues for an IP address.
#   3. http://<ipv4>/ redirects to https://<ipv4>/ (Caddy's automatic redirect; port 80 is open for
#      the HTTP-01 challenge, and an operator's browser lands on the secure origin).
#
# Sources: https://letsencrypt.org/docs/profiles/ (shortlived: "Identifier Types: DNS, IP", ~160h) ·
# https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability/ · deploy/selfhost/Caddyfile.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

IP="${1:?usage: $0 <ipv4>}"
[[ "$IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || ci_fail "not an IPv4 address: $IP"
ORIGIN="https://$IP"
ORIGIN_TIMEOUT="${ORIGIN_TIMEOUT:-300}"
MAX_VALID_DAYS=7

ci_log "1. $ORIGIN/api/health with a publicly trusted certificate (up to ${ORIGIN_TIMEOUT}s)"
waited=0
last=""
until last="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$ORIGIN/api/health" 2>&1)" && [ "$last" = 200 ]; do
	[ "$waited" -lt "$ORIGIN_TIMEOUT" ] || ci_fail "$ORIGIN/api/health did not answer 200 with a trusted certificate within ${ORIGIN_TIMEOUT}s (last: $last)"
	sleep 10
	waited=$((waited + 10))
done
ci_pass "$ORIGIN/api/health 200 over a certificate curl trusts, after ${waited}s"

ci_log "2. the certificate: IP SAN, Let's Encrypt production, shortlived"
pem="$(mktemp)"
# No -servername: a client of https://<ip> sends no SNI, and that handshake is the one to prove.
openssl s_client -connect "$IP:443" -showcerts </dev/null 2>/dev/null | openssl x509 -outform PEM >"$pem" ||
	ci_fail "could not read the certificate $IP:443 serves without SNI"
text="$(openssl x509 -in "$pem" -noout -text)"
issuer="$(openssl x509 -in "$pem" -noout -issuer)"
printf '  %s\n  %s\n' "$issuer" "$(openssl x509 -in "$pem" -noout -dates | tr '\n' ' ')"
printf '%s\n' "$text" | grep -qE "IP Address:$IP(,|$)" || ci_fail "the certificate has no IP Address SAN for $IP"
case "$issuer" in
	*STAGING* | *Staging* | *staging*) ci_fail "the certificate is from a staging CA: $issuer" ;;
	*"O = Let's Encrypt"* | *"O=Let's Encrypt"*) ;;
	*) ci_fail "the certificate is not from Let's Encrypt: $issuer" ;;
esac
start="$(date -u -d "$(openssl x509 -in "$pem" -noout -startdate | cut -d= -f2)" +%s)"
end="$(date -u -d "$(openssl x509 -in "$pem" -noout -enddate | cut -d= -f2)" +%s)"
days=$(((end - start) / 86400))
[ "$days" -le "$MAX_VALID_DAYS" ] || ci_fail "the certificate is valid for $days days; an IP-address certificate (shortlived profile) is about 6"
rm -f "$pem"
ci_pass "IP Address SAN $IP, Let's Encrypt production, valid ${days} days (shortlived)"

ci_log "3. http://$IP/ redirects to $ORIGIN/"
loc="$(curl -sS -o /dev/null -w '%{redirect_url}' --max-time 15 "http://$IP/")" || ci_fail "http://$IP/ did not answer"
case "$loc" in
	"$ORIGIN/"*) ci_pass "http://$IP/ → $loc" ;;
	*) ci_fail "http://$IP/ does not redirect to $ORIGIN/ (redirect: '${loc:-none}')" ;;
esac
