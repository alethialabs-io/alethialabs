// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The binding gate (service ledger D5/D6, #10683: an unresolvable facet is refused before apply).
//
// A binding injects facets of a database, a cache or a bucket into a service's environment. The
// renderer fails a facet closed when it cannot resolve it — the env var is left out and a warning is
// attached to the deploy. That is safe but late: the plan said nothing, the apply ran, and the person
// learns only after the cluster exists that the service boots without its connection. This gate asks
// the renderer's OWN table (manifests.BindingFacetProblem) the same question before anything is
// provisioned, so what the plan refuses is exactly what the render would leave out, with the same
// sentence.
//
// What it cannot see is left to the render: an output that turns out empty after apply, a BYO-IaC
// module's outputs, a project secret's store, and a queue (its lane gates it).

// validateBindings refuses a bucket binding a cloud cannot serve with a per-service identity (every
// cloud but AWS and Azure), or one it can but whose design is incomplete — a binding no existing
// project can hold. Every other problem is a plan WARNING
// (BindingPlanWarnings): those designs deployed before, so refusing them would turn a working
// project's next plan red.
func validateBindings(config *types.ProjectConfig, cloud string) error {
	problems := manifests.BindingProblems(cloud, config.Services, config.Databases, config.Caches)
	// Where a per-service bucket identity is built (AWS, Azure; #10824), what the per-facet table cannot
	// see: a bucket the design lacks, and a bucket beside a keyless database on one service.
	problems = append(problems, manifests.BucketBindingProblems(cloud, config.Services, config.StorageBuckets, config.Databases)...)
	for _, p := range problems {
		if !p.Refuse {
			continue
		}
		field := fmt.Sprintf("service %q's binding to %s %q", p.Service, p.Target.Kind, p.Target.Name)
		got := "bound"
		if p.Env != "" {
			field = fmt.Sprintf("service %q's binding to %s %q (env %s, facet %s)", p.Service, p.Target.Kind, p.Target.Name, p.Env, p.Facet)
			got = "injected"
		}
		return configError(field, got, p.Reason)
	}
	return nil
}

// BindingPlanWarnings returns one sentence per binding facet this cloud will not hand to a service,
// for the plan to print before apply: what the service will not receive, and why. Refusals are not
// repeated here (ValidateConfig returns them).
func BindingPlanWarnings(config *types.ProjectConfig, cloud string) []string {
	var out []string
	for _, p := range manifests.BindingProblems(cloud, config.Services, config.Databases, config.Caches) {
		if !p.Refuse {
			out = append(out, p.Warning())
		}
	}
	return out
}
