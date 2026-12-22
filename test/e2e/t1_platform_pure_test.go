// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
)

// TestT1CtxBudgetKeepsTheLeanTiersNumber pins that deriving the context did not move the lean tier:
// 8m job wait + 12m30s ArgoCD budget + headroom is the 24m30s T1 used as a literal.
func TestT1CtxBudgetKeepsTheLeanTiersNumber(t *testing.T) {
	if got, want := t1CtxBudget(t1WaitDefault, argoBudgetFor(3)), 24*time.Minute+30*time.Second; got != want {
		t.Fatalf("lean T1 context = %s, want %s", got, want)
	}
}

// TestT1CtxBudgetGrowsWithTheWaits is the defect the derivation fixes: a raised job wait or a full
// surface must widen the context by exactly as much, never be cancelled short by a fixed literal.
func TestT1CtxBudgetGrowsWithTheWaits(t *testing.T) {
	lean := t1CtxBudget(t1WaitDefault, argoBudgetFor(3))
	full := t1CtxBudget(30*time.Minute, argoBudgetFor(expectedCatalogSize))
	if want := lean + (30*time.Minute - t1WaitDefault) + (argoBudgetFor(expectedCatalogSize) - argoBudgetFor(3)); full != want {
		t.Fatalf("full-surface T1 context = %s, want %s", full, want)
	}
}

// TestKindStubbedAddOnsAreCatalogAddOns: a stub for an add-on that was renamed or removed would
// withhold nothing and say it withheld something.
func TestKindStubbedAddOnsAreCatalogAddOns(t *testing.T) {
	for id, e := range kindStubbedAddOns {
		if _, err := CatalogAddOn(id); err != nil {
			t.Errorf("kindStubbedAddOns[%q] is not a catalog add-on: %v", id, err)
		}
		if e.Why == "" || e.Issue == "" || e.Kind == "" {
			t.Errorf("kindStubbedAddOns[%q] needs a Kind, a Why and an Issue: %+v", id, e)
		}
		if len(e.Clouds) != 0 {
			t.Errorf("kindStubbedAddOns[%q] carries Clouds %v; the map is kind-only already", id, e.Clouds)
		}
	}
}

// withStub installs a synthetic kind stub for one test: the real map is empty (measured), and a
// mechanism whose firing arm cannot be exercised is a mechanism that reports green.
func withStub(t *testing.T, id string) {
	t.Helper()
	saved := kindStubbedAddOns
	kindStubbedAddOns = map[string]AddOnExclusion{id: {Kind: NeedsCloud, Why: "synthetic", Issue: "#0"}}
	t.Cleanup(func() { kindStubbedAddOns = saved })
}

// TestPartitionKindPlatformAddOns: a stubbed add-on is withheld, everything else asserted, and the
// withheld report names it with its kind.
func TestPartitionKindPlatformAddOns(t *testing.T) {
	withStub(t, "external-dns")
	dns := argocd.AddOnAppName("external-dns")
	reloader := argocd.AddOnAppName("reloader")
	asserted, withheld := PartitionKindPlatformAddOns("hetzner", []string{reloader, dns, "external-secrets-operator"})
	if len(withheld) != 1 || withheld[0] != dns {
		t.Fatalf("withheld = %v, want [%s]", withheld, dns)
	}
	if len(asserted) != 2 {
		t.Fatalf("asserted = %v, want reloader and external-secrets-operator", asserted)
	}
	if d := DescribeKindWithheld("hetzner", withheld); !strings.Contains(d, dns) || !strings.Contains(d, string(NeedsCloud)) {
		t.Fatalf("withheld report does not name %s and its kind: %s", dns, d)
	}
}

// TestKindWithheldRatchetFires: a withheld add-on observed Healthy+Synced is STALE — the check that
// keeps the list from outliving its reason has a firing arm.
func TestKindWithheldRatchetFires(t *testing.T) {
	withStub(t, "external-dns")
	dns := argocd.AddOnAppName("external-dns")
	observed := map[string]argoAppState{dns: {Health: "Healthy", Sync: "Synced"}}
	stale, _ := staleExclusions(observed, kindWithheldByAppName("hetzner"), "hetzner", []string{dns})
	if len(stale) != 1 {
		t.Fatalf("a Healthy+Synced withheld add-on must be reported stale, got %v", stale)
	}
	observed[dns] = argoAppState{Health: "Degraded", Sync: "Synced"}
	if stale, _ := staleExclusions(observed, kindWithheldByAppName("hetzner"), "hetzner", []string{dns}); len(stale) != 0 {
		t.Fatalf("a Degraded withheld add-on is not stale, got %v", stale)
	}
}

// TestT1DumpArgv pins the two failure-dump listings the kind run adds.
func TestT1DumpArgv(t *testing.T) {
	if got := strings.Join(t1AppsWideArgv(), " "); got != "get applications.argoproj.io -A -o wide" {
		t.Fatalf("apps argv = %q", got)
	}
	if got := strings.Join(t1EventsArgv(), " "); got != "get events -A --sort-by=.lastTimestamp" {
		t.Fatalf("events argv = %q", got)
	}
}

// TestKindPlatformAssertsEveryAddOnToday pins the measured state: nothing is withheld on kind, so a
// green run asserts the whole catalog. Adding an entry must update this test and say why.
func TestKindPlatformAssertsEveryAddOnToday(t *testing.T) {
	if n := len(kindStubbedAddOns); n != 0 {
		t.Fatalf("kindStubbedAddOns has %d entries; the measured kind run converged every add-on but vault (a harness gap, fixed in the workflow)", n)
	}
	if _, withheld := PartitionKindPlatformAddOns("hetzner", []string{argocd.AddOnAppName("external-dns")}); len(withheld) != 0 {
		t.Fatalf("external-dns withheld on kind: %v", withheld)
	}
}
