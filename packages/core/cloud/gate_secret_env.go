// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The secret-environment-variable gate (#10684), in its own file so the lane that builds a store on
// another cloud lifts it by editing this file, manifests.SecretEnvStoreFor and the contract alone.
//
// A secret variable is read by the service's own identity from the cloud's secret store. On a cloud
// with no such store the value would have nowhere to live, and a reference that is not the service's
// own entry would name a secret its identity is never granted. Both are refused here, before anything
// is provisioned, with the sentence manifests.SecretEnvProblems gives, rather than rendered and
// reported as a skipped variable after the deploy succeeded.

// validateSecretEnv refuses the first problem with a service's secret environment variables.
func validateSecretEnv(config *types.ProjectConfig, cloud string) error {
	problems := manifests.SecretEnvProblems(cloud, config.EnvironmentID, config.Services, config.Databases)
	if len(problems) == 0 {
		return nil
	}
	p := problems[0]
	field := fmt.Sprintf("service %q's secret environment variables", p.Service)
	if p.Variable != "" {
		field = fmt.Sprintf("service %q's secret environment variable %s", p.Service, p.Variable)
	}
	return configError(field, "declared", p.Reason)
}
