// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package netaddr classifies IP addresses: which are public, globally routable unicast. The
// repository URL rule (packages/core/git) and the sandbox's per-job egress proxy
// (packages/core/sandbox/egress) both admit only public addresses, through this one definition.
package netaddr

import "net/netip"

// mustPrefixes parses a fixed list of CIDRs; it panics on a malformed literal, which a test catches.
func mustPrefixes(cidrs ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(cidrs))
	for i, c := range cidrs {
		out[i] = netip.MustParsePrefix(c)
	}
	return out
}

// nonPublicV4 is every IPv4 range that is not public unicast — the same list as the console's
// isPublicUnicastV4 (apps/console/lib/net/ssrf-guard.ts).
var nonPublicV4 = mustPrefixes(
	"0.0.0.0/8",       // "this network" / unspecified
	"10.0.0.0/8",      // private
	"127.0.0.0/8",     // loopback
	"169.254.0.0/16",  // link-local, including the cloud metadata address 169.254.169.254
	"172.16.0.0/12",   // private
	"192.168.0.0/16",  // private
	"100.64.0.0/10",   // carrier-grade NAT
	"192.0.0.0/24",    // IETF protocol assignments
	"192.0.2.0/24",    // TEST-NET-1
	"192.88.99.0/24",  // 6to4 relay anycast
	"198.18.0.0/15",   // benchmarking
	"198.51.100.0/24", // TEST-NET-2
	"203.0.113.0/24",  // TEST-NET-3
	"224.0.0.0/4",     // multicast
	"240.0.0.0/4",     // reserved, including broadcast
)

// nonPublicV6 is every IPv6 range that is not public unicast and carries no embedded IPv4 to
// re-classify — the same list as the console's isPublicUnicastV6.
var nonPublicV6 = mustPrefixes(
	"fc00::/7",      // unique-local (ULA)
	"fe80::/10",     // link-local
	"fec0::/10",     // site-local (deprecated)
	"ff00::/8",      // multicast
	"2001:db8::/32", // documentation
	"2001::/32",     // Teredo
	"100::/64",      // discard
)

// nat64 is the well-known NAT64 prefix; its last 32 bits are an IPv4 address.
var nat64 = netip.MustParsePrefix("64:ff9b::/96")

// sixToFour is the 6to4 prefix; its next 32 bits are an IPv4 address.
var sixToFour = netip.MustParsePrefix("2002::/16")

// IsPublicUnicast reports whether a is a public, globally routable unicast address. IPv4-mapped,
// IPv4-compatible, NAT64 and 6to4 IPv6 forms are unwrapped and their IPv4 re-classified.
func IsPublicUnicast(a netip.Addr) bool {
	a = a.WithZone("")
	if !a.IsValid() {
		return false
	}
	if a.Is4In6() {
		a = a.Unmap()
	}
	if a.Is4() {
		return isPublicV4(a)
	}
	b := a.As16()
	if allZero(b[:12]) {
		v4 := netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
		if v4 == netip.AddrFrom4([4]byte{}) || v4 == netip.AddrFrom4([4]byte{0, 0, 0, 1}) {
			return false // :: unspecified, ::1 loopback
		}
		return isPublicV4(v4) // IPv4-compatible (deprecated)
	}
	if nat64.Contains(a) {
		return isPublicV4(netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]}))
	}
	if sixToFour.Contains(a) {
		return isPublicV4(netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}))
	}
	for _, p := range nonPublicV6 {
		if p.Contains(a) {
			return false
		}
	}
	// The rest of 0000::/8 is reserved; global unicast is 2000::/3.
	return b[0] != 0
}

// isPublicV4 reports whether the IPv4 address a is public unicast.
func isPublicV4(a netip.Addr) bool {
	for _, p := range nonPublicV4 {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// allZero reports whether every byte of b is zero.
func allZero(b []byte) bool {
	for _, x := range b {
		if x != 0 {
			return false
		}
	}
	return true
}
