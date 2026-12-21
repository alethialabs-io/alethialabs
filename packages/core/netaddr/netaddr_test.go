// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package netaddr

import (
	"net/netip"
	"testing"
)

// TestIsPublicUnicast pins the classification both ways, including the IPv6 forms that carry an
// IPv4 address to re-classify. The repository URL rule's own table (git/repourl_test.go) covers the
// same function through its wrapper.
func TestIsPublicUnicast(t *testing.T) {
	for ip, want := range map[string]bool{
		"1.1.1.1": true, "8.8.8.8": true, "2606:4700:4700::1111": true,
		"10.0.0.1": false, "127.0.0.1": false, "169.254.169.254": false, "172.16.5.4": false,
		"192.168.1.1": false, "100.64.0.1": false, "0.0.0.0": false, "224.0.0.1": false,
		"::1": false, "::": false, "fd00::1": false, "fe80::1": false,
		"::ffff:10.0.0.1": false, "::ffff:1.1.1.1": true, "64:ff9b::a00:1": false, "2002:a00:1::": false,
	} {
		if got := IsPublicUnicast(netip.MustParseAddr(ip)); got != want {
			t.Errorf("IsPublicUnicast(%s) = %v, want %v", ip, got, want)
		}
	}
	if IsPublicUnicast(netip.Addr{}) {
		t.Error("the zero Addr is not public")
	}
}
