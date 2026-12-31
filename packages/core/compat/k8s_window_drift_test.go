// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package compat_test

// The Kubernetes minors a cloud offers are written down in three places: k8s_cloud in
// packages/core/compat/matrix.json (the source of truth), the version lists of
// packages/core/catalog/catalog.json (what the console offers), and the integer window literals of
// each template's COMPAT-001 gate (infra/templates/project/<cloud>/checks_compat.tf). Each of the two
// copies said "keep in lockstep" and nothing held them to it, so trimming a version from the matrix
// could leave a template admitting it. This test holds them to the matrix.

import (
	"encoding/json"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
)

// k8sMinor parses the minor of "1.35" (35), failing the test on anything else.
func k8sMinor(t *testing.T, v string) int {
	t.Helper()
	parts := strings.Split(v, ".")
	if len(parts) != 2 || parts[0] != "1" {
		t.Fatalf("matrix k8s version %q is not a 1.N minor", v)
	}
	n, err := strconv.Atoi(parts[1])
	if err != nil {
		t.Fatalf("matrix k8s version %q: %v", v, err)
	}
	return n
}

// windowRe matches the gate's integer window: `local.<x>_k8s_minor >= 35 && local.<x>_k8s_minor <= 35`.
var windowRe = regexp.MustCompile(`_k8s_minor >= (\d+) && local\.\w+_k8s_minor <= (\d+)`)

// TestTemplateK8sWindowTracksMatrix checks every template's COMPAT-001 window against the matrix:
// the window's bounds are the lowest and highest supported minor, and the supported minors fill the
// window with no gap (a range gate cannot express a gap, so a gap would admit an unsupported minor).
func TestTemplateK8sWindowTracksMatrix(t *testing.T) {
	root := repoRoot(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	m := compat.MustLoad()
	// Hetzner pins one Talos-installed patch and gates it in its own checks_compat.tf, which the
	// Talos coupling tests already cover; the four managed clouds gate a minor range.
	for _, cloud := range []string{"aws", "gcp", "azure", "alibaba"} {
		ck, ok := m.K8sCloud[cloud]
		if !ok || len(ck.Supported) == 0 {
			t.Fatalf("matrix k8s_cloud has no supported versions for %s", cloud)
		}
		minors := make([]int, 0, len(ck.Supported))
		for _, v := range ck.Supported {
			minors = append(minors, k8sMinor(t, v))
		}
		slices.Sort(minors)
		lo, hi := minors[0], minors[len(minors)-1]
		if hi-lo+1 != len(minors) {
			t.Errorf("%s: matrix supported minors %v have a gap; the template's range gate would admit the missing ones", cloud, ck.Supported)
		}
		if !slices.Contains(ck.Supported, ck.Default) {
			t.Errorf("%s: matrix default %q is not in its supported list %v", cloud, ck.Default, ck.Supported)
		}

		rel := filepath.Join("infra", "templates", "project", cloud, "checks_compat.tf")
		src := readRepoFile(t, root, rel)
		found := windowRe.FindAllStringSubmatch(src, -1)
		// One in the warning `check`, one in the blocking precondition.
		if len(found) != 2 {
			t.Fatalf("%s: found %d COMPAT-001 window literals, want 2 (the check and the precondition)", rel, len(found))
		}
		for _, f := range found {
			gotLo, _ := strconv.Atoi(f[1])
			gotHi, _ := strconv.Atoi(f[2])
			if gotLo != lo || gotHi != hi {
				t.Errorf("%s: window 1.%d-1.%d, matrix k8s_cloud.%s is 1.%d-1.%d — move them together", rel, gotLo, gotHi, cloud, lo, hi)
			}
		}
	}
}

// TestCatalogK8sVersionsTrackMatrix checks that the console's version lists, in both places the
// catalog carries them, offer exactly the matrix's supported minors for each cloud.
func TestCatalogK8sVersionsTrackMatrix(t *testing.T) {
	root := repoRoot(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	m := compat.MustLoad()
	var cat struct {
		Compute map[string]struct {
			DefaultK8sVersion string   `json:"default_k8s_version"`
			K8sVersions       []string `json:"k8s_versions"`
		} `json:"compute"`
		Live struct {
			K8sVersions map[string][]string `json:"k8sVersions"`
		} `json:"live"`
	}
	if err := json.Unmarshal([]byte(readRepoFile(t, root, filepath.Join("packages", "core", "catalog", "catalog.json"))), &cat); err != nil {
		t.Fatalf("parse catalog.json: %v", err)
	}
	for cloud, ck := range m.K8sCloud {
		want := slices.Clone(ck.Supported)
		slices.Sort(want)
		comp, ok := cat.Compute[cloud]
		if !ok {
			continue // a cloud with no compute catalog offers no version list to drift
		}
		got := slices.Clone(comp.K8sVersions)
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Errorf("catalog compute.%s.k8s_versions = %v, matrix k8s_cloud.%s.supported = %v", cloud, comp.K8sVersions, cloud, ck.Supported)
		}
		if comp.DefaultK8sVersion != ck.Default {
			t.Errorf("catalog compute.%s.default_k8s_version = %q, matrix default = %q", cloud, comp.DefaultK8sVersion, ck.Default)
		}
		live := slices.Clone(cat.Live.K8sVersions[cloud])
		slices.Sort(live)
		if !slices.Equal(live, want) {
			t.Errorf("catalog live.k8sVersions.%s = %v, matrix k8s_cloud.%s.supported = %v", cloud, cat.Live.K8sVersions[cloud], cloud, ck.Supported)
		}
	}
}
