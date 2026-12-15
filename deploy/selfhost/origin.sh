# shellcheck shell=sh
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The instance's public origin: which certificate Caddy should get for the DOMAIN the operator gave.
# Sourced by deploy/install.sh (POSIX sh, so it runs before Docker exists); never executed. Tested by
# scripts/ci/selfhost-caddy-tls-test.sh.
#
#   tls_mode_for DOMAIN    prints the ALETHIA_TLS_MODE for it (deploy/selfhost/Caddyfile):
#     public-ip   DOMAIN is a PUBLIC IPv4 address. Let's Encrypt issues for an IP address only under
#                 its `shortlived` profile, and only for an address it can reach, so a private,
#                 loopback, shared, link-local, documentation or multicast address is not one.
#     auto        anything else: a DNS name, a non-public IPv4 address (Caddy's default there is its
#                 own local CA, as before), an IPv6 literal (not offered here: it needs a bracketed
#                 site address, and Caddy's HTTP-01 path for IPv6 was fixed only in 2026), or empty.

# is_ipv4 S — S is four dot-separated decimal octets, each 0-255, with no leading zeros.
is_ipv4() {
	case "$1" in
		'' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
	esac
	_ifs="$IFS"
	IFS=.
	# shellcheck disable=SC2086 # split on the dots, on purpose
	set -- $1
	IFS="$_ifs"
	[ "$#" -eq 4 ] || return 1
	for _o in "$@"; do
		case "$_o" in 0?*) return 1 ;; esac
		[ "${#_o}" -le 3 ] && [ "$_o" -le 255 ] || return 1
	done
	return 0
}

# is_public_ipv4 S — S is an IPv4 address outside every special-purpose block a public CA cannot
# validate (IANA IPv4 Special-Purpose Address Registry, RFC 6890 and its updates).
is_public_ipv4() {
	is_ipv4 "$1" || return 1
	_ifs="$IFS"
	IFS=.
	# shellcheck disable=SC2086 # split on the dots, on purpose
	set -- $1
	IFS="$_ifs"
	_a="$1" _b="$2" _c="$3"
	[ "$_a" -eq 0 ] && return 1                                         # 0.0.0.0/8 "this network"
	[ "$_a" -eq 10 ] && return 1                                        # 10.0.0.0/8 private
	[ "$_a" -eq 100 ] && [ "$_b" -ge 64 ] && [ "$_b" -le 127 ] && return 1 # 100.64.0.0/10 shared (CGNAT)
	[ "$_a" -eq 127 ] && return 1                                       # loopback
	[ "$_a" -eq 169 ] && [ "$_b" -eq 254 ] && return 1                  # link-local
	[ "$_a" -eq 172 ] && [ "$_b" -ge 16 ] && [ "$_b" -le 31 ] && return 1 # 172.16.0.0/12 private
	[ "$_a" -eq 192 ] && [ "$_b" -eq 0 ] && [ "$_c" -eq 0 ] && return 1   # 192.0.0.0/24 IETF
	[ "$_a" -eq 192 ] && [ "$_b" -eq 0 ] && [ "$_c" -eq 2 ] && return 1   # TEST-NET-1
	[ "$_a" -eq 192 ] && [ "$_b" -eq 168 ] && return 1                  # 192.168.0.0/16 private
	[ "$_a" -eq 198 ] && [ "$_b" -ge 18 ] && [ "$_b" -le 19 ] && return 1 # 198.18.0.0/15 benchmarking
	[ "$_a" -eq 198 ] && [ "$_b" -eq 51 ] && [ "$_c" -eq 100 ] && return 1 # TEST-NET-2
	[ "$_a" -eq 203 ] && [ "$_b" -eq 0 ] && [ "$_c" -eq 113 ] && return 1  # TEST-NET-3
	[ "$_a" -ge 224 ] && return 1                                       # multicast, reserved, broadcast
	return 0
}

# tls_mode_for DOMAIN — the ALETHIA_TLS_MODE for DOMAIN (above).
tls_mode_for() {
	if is_public_ipv4 "$1"; then
		printf 'public-ip\n'
	else
		printf 'auto\n'
	fi
}
