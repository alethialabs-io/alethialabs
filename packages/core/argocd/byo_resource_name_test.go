// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/names"
)

// TestByoProjectNameForKeepsExistingNames pins that a project without a resource name (created
// before they existed) keeps the AppProject name the frozen rule gave it.
func TestByoProjectNameForKeepsExistingNames(t *testing.T) {
	for _, name := range []string{"Web Shop", "Søren's API", "a--b", "Плащания"} {
		if got, want := ByoProjectNameFor(name, ""), ByoProjectName(name); got != want {
			t.Errorf("ByoProjectNameFor(%q, \"\") = %q, want the frozen %q", name, got, want)
		}
	}
}

// TestByoProjectNameForUsesTheResourceName pins that two projects whose display names the frozen
// rule folds to one AppProject (both non-Latin names fall back to "byo-project") get two when they
// have resource names, and that the result is a DNS label within the limit.
func TestByoProjectNameForUsesTheResourceName(t *testing.T) {
	a := ByoProjectNameFor("Плащания", "plashtaniya")
	b := ByoProjectNameFor("Тест", "test")
	if a == b {
		t.Fatalf("two projects share the AppProject %q", a)
	}
	if a != "byo-plashtaniya" || b != "byo-test" {
		t.Errorf("got %q and %q, want byo-plashtaniya and byo-test", a, b)
	}
	for _, n := range []string{a, b} {
		if !IsByoProjectName(n) {
			t.Errorf("%q is not recognised as a BYO AppProject", n)
		}
	}
}

// TestByoProjectNameForStaysDistinctAtTheLimit pins that two 63-character resource names that
// share their first 59 characters still give two AppProject names within 63 characters: the
// prefix pushes them over the limit, and a plain cut would make them one.
func TestByoProjectNameForStaysDistinctAtTheLimit(t *testing.T) {
	base := strings.Repeat("a", 59)
	x := ByoProjectNameFor("x", base+"-one")
	y := ByoProjectNameFor("y", base+"-two")
	if x == y {
		t.Fatalf("two resource names share the AppProject %q", x)
	}
	for _, n := range []string{x, y} {
		if len(n) > names.SlugMaxLength || !names.NamespacePattern.MatchString(n) {
			t.Errorf("%q is not a DNS label within %d", n, names.SlugMaxLength)
		}
	}
}
