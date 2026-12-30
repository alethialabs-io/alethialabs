// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package names

import (
	"strings"
	"testing"
)

// TestProjectResourceName pins the fallback: the resource name when there is one, else the display
// name unchanged.
func TestProjectResourceName(t *testing.T) {
	if got := ProjectResourceName("Плащания", "plashtaniya"); got != "plashtaniya" {
		t.Errorf("got %q, want plashtaniya", got)
	}
	if got := ProjectResourceName("Web Shop", ""); got != "Web Shop" {
		t.Errorf("got %q, want the display name unchanged", got)
	}
}

// TestBoundedUnique pins that a name within the limit is unchanged and that two over it which share
// their first SlugMaxLength characters stay distinct and within the limit.
func TestBoundedUnique(t *testing.T) {
	if got := BoundedUnique("byo-shop"); got != "byo-shop" {
		t.Errorf("got %q, want byo-shop", got)
	}
	a := BoundedUnique(strings.Repeat("a", 70) + "1")
	b := BoundedUnique(strings.Repeat("a", 70) + "2")
	if a == b || len(a) > SlugMaxLength || len(b) > SlugMaxLength {
		t.Errorf("got %q and %q", a, b)
	}
	if !NamespacePattern.MatchString(a) {
		t.Errorf("%q is not a DNS label", a)
	}
}
