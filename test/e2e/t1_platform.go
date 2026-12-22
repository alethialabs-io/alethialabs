// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
)

// THE PLATFORM LAYER ON KIND — the free half of the real-cloud full bar.
//
// The full bar (e2e-nightly.yml, full_bar=true) proves two different things in one paid run:
//
//  1. the CLOUD APPLY: the project template builds a real cluster on a real cloud, and
//  2. the PLATFORM LAYER on top of it: the runner installs ArgoCD, renders the platform
//     Applications and every catalog add-on, and every one of them reaches Healthy+Synced.
//
// Only (1) needs a cloud. (2) is the same runner code on any conformant cluster, so a regression in
// it — a chart bump, a values change, a renderer change, an ArgoCD pin — used to cost a paid cloud
// run to find. platform-kind.yml runs (2) on a kind cluster on a GitHub-hosted runner (free on this
// public repo): T1 (t1_provision_test.go) with ALETHIA_E2E_ALL_ADDONS=1, which seeds the whole
// catalog exactly as the full bar does. The runner is the real binary, ArgoCD is installed by the
// runner's own installArgoCD at the pinned chart, and the add-ons come from the generated fixture.
//
// This file is UNTAGGED for the same reason t1_diag.go is: the T1 test is behind `e2e_t1`, and the
// arithmetic and the withheld set are pinned by t1_platform_pure_test.go in the ordinary
// `go test ./...`.

// t1CtxHeadroom is the part of T1's context reserved for the runner build, the kind boot and the
// teardown — the work that is neither the job wait nor the ArgoCD convergence wait.
const t1CtxHeadroom = 4 * time.Minute

// t1CtxBudget is T1's whole-test context: the job wait, plus the ArgoCD convergence wait, plus
// t1CtxHeadroom. For the lean tier (8m + 12m30s) it is the 24m30s T1 always used; it was a literal,
// so raising ALETHIA_E2E_T1_WAIT or seeding the full surface (a 35m+ convergence budget) used to
// leave the context where it was and cancel the wait short — reported as an ArgoCD timeout rather
// than as a context nobody resized.
func t1CtxBudget(wait, argo time.Duration) time.Duration {
	return wait + argo + t1CtxHeadroom
}

// NeedsCloud — the add-on needs a cloud SERVICE that a kind cluster has no stand-in for (a DNS
// provider's API and a credential for it). Distinct from NeedsUserConfig: on a real cloud the runner
// supplies it; on kind nothing can.
const NeedsCloud AddOnExclusionKind = "needs-cloud"

// kindStubbedAddOns are the catalog add-ons the kind run INSTALLS and OBSERVES but does not require
// to converge, because what they need is a cloud service, not a chart that works. Keyed on the
// catalog ID, like addOnExclusions.
//
// It is a SEPARATE map from addOnExclusions on purpose: that one records what cannot converge at
// catalog defaults on a real cloud, and its entries must name a fixture cloud
// (TestExclusionCloudsAreRealFixtureClouds). kind has no fixture — it runs the hetzner fixture,
// because T1 drives the local kind module as Provider="hetzner" — so a kind-only fact belongs here.
//
// The cloud-specific bits that ARE stubbed rather than withheld live in the workflow, not here:
// LoadBalancer Services get an address from cloud-provider-kind (the stand-in for a cloud's LB
// controller, which ingress-nginx and traefik need to report Healthy), and Docker Hub pulls inside
// the node go through the mirror (scripts/e2e/kind-platform-stubs.sh).
//
// Same ratchet as addOnExclusions: an entry that reaches Healthy+Synced reds the run, so the list
// can only shrink by being true.
//
// EMPTY, and measured so. external-dns was the one expected entry (the hetzner fixture resolves it
// to the Hetzner DNS webhook, and kind has no token or zone), but the first run (platform-kind.yml
// on #9830) saw it reach Healthy+Synced, so withholding it would have been stale on arrival — the
// same per-cloud fact addOnExclusions records for hetzner. That run converged 18 of 19 catalog
// add-ons; the 19th, vault, failed on a harness gap (no runner image for its bootstrap Job), which
// the workflow fixes rather than excuses here.
var kindStubbedAddOns = map[string]AddOnExclusion{}

// kindWithheldByAppName is the kind run's whole withheld set, keyed by Application name: the
// fixture cloud's own exclusions (addOnExclusions for fixtureCloud) plus kindStubbedAddOns. The
// kind entries carry no Clouds list, so appliesTo holds for them on any cloud name.
func kindWithheldByAppName(fixtureCloud string) map[string]AddOnExclusion {
	out := excludedAddOnAppNames(fixtureCloud)
	for id, e := range kindStubbedAddOns {
		out[argocd.AddOnAppName(id)] = e
	}
	return out
}

// PartitionKindPlatformAddOns splits the derived expected set into ASSERTED and WITHHELD for the
// kind run. Call it after RequireAllAddOnsExpected, for the reason PartitionExcludedAddOns gives.
func PartitionKindPlatformAddOns(fixtureCloud string, expected []string) (asserted, withheld []string) {
	ex := kindWithheldByAppName(fixtureCloud)
	for _, name := range expected {
		if _, ok := ex[name]; ok {
			withheld = append(withheld, name)
			continue
		}
		asserted = append(asserted, name)
	}
	sort.Strings(withheld)
	return asserted, withheld
}

// DescribeKindWithheld renders the kind run's withheld set for the log, so a green run says what it
// did not assert.
func DescribeKindWithheld(fixtureCloud string, withheld []string) string {
	if len(withheld) == 0 {
		return "kind platform layer: no add-ons withheld, every catalog add-on's health is asserted"
	}
	ex := kindWithheldByAppName(fixtureCloud)
	var b strings.Builder
	fmt.Fprintf(&b, "kind platform layer: %d add-on(s) WITHHELD (installed and observed, not required to converge):", len(withheld))
	for _, name := range withheld {
		e := ex[name]
		fmt.Fprintf(&b, "\n  - %s [%s] %s — %s", name, e.Kind, e.Issue, e.Why)
	}
	return b.String()
}

// AssertNoStaleKindWithheld is AssertNoStaleAddOnExclusions for the kind run: a withheld add-on that
// reached Healthy+Synced reds the run, so the list cannot outlive the reason for it.
func AssertNoStaleKindWithheld(ctx context.Context, kubeconfigPath, fixtureCloud string, withheld []string) error {
	if len(withheld) == 0 {
		return nil
	}
	raw, err := kubectlGetArgoApps(ctx, kubeconfigPath)
	if err != nil {
		return fmt.Errorf("stale-withheld check could not list ArgoCD Applications: %w", err)
	}
	observed, err := parseArgoApps(raw)
	if err != nil {
		return fmt.Errorf("stale-withheld check could not parse ArgoCD Applications: %w", err)
	}
	stale, abstained := staleExclusions(observed, kindWithheldByAppName(fixtureCloud), fixtureCloud, withheld)
	if len(abstained) > 0 {
		sort.Strings(abstained)
		fmt.Fprintf(os.Stderr, "argocd assert: stale-withheld check ABSTAINED on %d add-on(s):\n  - %s\n",
			len(abstained), strings.Join(abstained, "\n  - "))
	}
	if len(stale) == 0 {
		return nil
	}
	sort.Strings(stale)
	return fmt.Errorf("%d add-on(s) withheld on kind reached Healthy+Synced in this run:\n  - %s\n"+
		"Remove them from kindStubbedAddOns (test/e2e/t1_platform.go) or addOnExclusions: a withheld entry left standing after the thing works understates the run",
		len(stale), strings.Join(stale, "\n  - "))
}

// t1AppsWideArgv is the kubectl argv (after --kubeconfig) listing every ArgoCD Application, wide.
func t1AppsWideArgv() []string {
	return []string{"get", "applications.argoproj.io", "-A", "-o", "wide"}
}

// t1EventsArgv is the kubectl argv (after --kubeconfig) listing every namespace's events, oldest
// first, so the tail of the dump is the most recent.
func t1EventsArgv() []string {
	return []string{"get", "events", "-A", "--sort-by=.lastTimestamp"}
}
