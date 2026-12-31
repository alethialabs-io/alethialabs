// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// withService returns the realistic config carrying one image-sourced service of type t.
func withService(t types.ServiceWorkloadType) *types.ProjectConfig {
	c := realisticConfig()
	c.Services = []types.ProjectServiceConfig{{
		Name:   "worker",
		Type:   t,
		Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/worker@sha256:" + strings.Repeat("a", 64)},
	}}
	return c
}

// TestValidateServiceTypesRefusesWhatRendersNothing pins both directions on every cloud: a
// deployment (or an unset type, which renders as one) is accepted; job, cronjob and statefulset are
// refused with a sentence that names the service and the way out.
func TestValidateServiceTypesRefusesWhatRendersNothing(t *testing.T) {
	for _, cloudName := range []string{"aws", "azure", "gcp", "alibaba", "hetzner", "civo"} {
		p, err := NewCloudProvider(cloudName)
		if err != nil {
			t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
		}
		for _, wt := range types.AllServiceWorkloadTypes {
			err := validateServices(withService(wt))
			if slices.Contains(RenderedServiceWorkloadTypes, wt) {
				if err != nil {
					t.Errorf("%s refused a %s service: %v", cloudName, wt, err)
				}
				continue
			}
			if err == nil {
				t.Errorf("%s accepted a %s service, which renders nothing", cloudName, wt)
				continue
			}
			if !strings.Contains(err.Error(), `"worker"`) || !strings.Contains(err.Error(), "change its type to deployment") {
				t.Errorf("refusal %q does not name the service and the fix", err)
			}
		}
		if err := validateServices(withService("")); err != nil {
			t.Errorf("%s refused a service with no type, which renders as a deployment: %v", cloudName, err)
		}
		// The provider runs the rule too, not only the helper.
		if err := p.ValidateConfig(withService(types.ServiceWorkloadTypeCronjob)); err == nil {
			t.Errorf("%s ValidateConfig accepted a cronjob service", cloudName)
		}
	}
}

// TestRenderedServiceWorkloadTypesMatchTheRenderer fails the day manifests.FromServices renders a
// type this list still refuses, or stops rendering one it accepts.
func TestRenderedServiceWorkloadTypesMatchTheRenderer(t *testing.T) {
	for _, wt := range types.AllServiceWorkloadTypes {
		svc := withService(wt).Services
		_, skipped, _ := manifests.FromServices(svc, manifests.Options{})
		renders := len(skipped) == 0
		if renders != slices.Contains(RenderedServiceWorkloadTypes, wt) {
			t.Errorf("%s: renderer renders = %v, RenderedServiceWorkloadTypes says %v (skipped: %v)",
				wt, renders, !renders, skipped)
		}
	}
}

// TestRenderedServiceWorkloadTypesMirror holds the console's copy of the list to this one, so the
// inspector, the design validator and the deploy agree on which types run.
func TestRenderedServiceWorkloadTypesMirror(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	src, err := os.ReadFile(filepath.Join(root, "apps/console/lib/validations/service-workload-types.ts"))
	if err != nil {
		t.Fatalf("read the console mirror: %v", err)
	}
	m := regexp.MustCompile(`RENDERED_SERVICE_WORKLOAD_TYPES = \[([^\]]*)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatal("RENDERED_SERVICE_WORKLOAD_TYPES not found in the console mirror")
	}
	var ts []types.ServiceWorkloadType
	for _, q := range regexp.MustCompile(`"([a-z]+)"`).FindAllSubmatch(m[1], -1) {
		ts = append(ts, types.ServiceWorkloadType(q[1]))
	}
	if !slices.Equal(ts, RenderedServiceWorkloadTypes) {
		t.Errorf("console lists %v, core lists %v", ts, RenderedServiceWorkloadTypes)
	}
}
