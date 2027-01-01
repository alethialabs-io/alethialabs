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

// validateBindings refuses the first binding facet this cloud cannot hand to a service.
func validateBindings(config *types.ProjectConfig, cloud string) error {
	problems := manifests.BindingProblems(cloud, config.Services, config.Databases, config.Caches)
	if len(problems) == 0 {
		return nil
	}
	p := problems[0]
	field := fmt.Sprintf("service %q's binding to %s %q", p.Service, p.Target.Kind, p.Target.Name)
	got := "bound"
	if p.Env != "" {
		field = fmt.Sprintf("service %q's binding to %s %q (env %s, facet %s)", p.Service, p.Target.Kind, p.Target.Name, p.Env, p.Facet)
		got = "injected"
	}
	return configError(field, got, p.Reason)
}
