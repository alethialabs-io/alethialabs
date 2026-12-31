// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"slices"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The service-type gate, in its own file so the lane that renders job, cronjob and statefulset
// (RUN-WORKLOADS) lifts it by editing this file and its test alone. validateServices (validate.go)
// calls it on every cloud.

// RenderedServiceWorkloadTypes are the workload types manifests.FromServices has a template for.
// Every other value of the enum is skipped at render time ("has no manifest template yet"), so a
// service holding one deploys nothing while the deploy reports success. The console mirrors this
// list (apps/console/lib/validations/service-workload-types.ts) and TestRenderedServiceWorkloadTypesMirror
// holds the two together.
var RenderedServiceWorkloadTypes = []types.ServiceWorkloadType{types.ServiceWorkloadTypeDeployment}

// validateServiceTypes refuses a service whose workload type renders nothing (job, cronjob and
// statefulset today). An empty type is a deployment: the column defaults to it and FromServices
// renders "" as one.
func validateServiceTypes(config *types.ProjectConfig) error {
	for _, s := range config.Services {
		if s.Type == "" || slices.Contains(RenderedServiceWorkloadTypes, s.Type) {
			continue
		}
		return configError(
			fmt.Sprintf("service %q's type", s.Name), s.Type,
			"Alethia renders only Deployment workloads today, so this service would not run; "+
				"change its type to deployment")
	}
	return nil
}
