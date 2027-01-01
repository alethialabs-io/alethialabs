// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"fmt"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// SecretEnvProblem is one reason a service's secret environment variables cannot be built.
type SecretEnvProblem struct {
	Service  string
	Variable string // "" when the problem is the service's, not one variable's
	Reason   string
}

// SecretEnvProblems returns what the plan must refuse about secret environment variables
// (secret_env.go), one sentence each, before anything is provisioned: a cloud that builds no store, a
// variable name that is invalid or repeated, a reference that is not the service's own entry in this
// environment, and a service that also binds a keyless database (one pod, one ServiceAccount). The
// reference is checked only when the environment is known, which it is for every plan. A design with
// no secret variable yields nothing.
func SecretEnvProblems(provider, environmentID string, services []types.ProjectServiceConfig, dbs []types.ProjectDatabaseConfig) []SecretEnvProblem {
	var out []SecretEnvProblem
	store := SecretEnvStoreFor(provider)
	for _, s := range services {
		if len(s.SecretEnv) == 0 {
			continue
		}
		if store == "" {
			reason := types.DesignFieldUnavailableReason("service", "secret_env", types.CloudProvider(provider))
			if reason == "" {
				reason = "Secret environment variables are built for AWS Secrets Manager and Azure Key Vault, not for this cloud yet."
			}
			out = append(out, SecretEnvProblem{Service: s.Name, Reason: reason})
			continue
		}
		for _, b := range s.Bindings {
			if KeylessDBTarget(b.Target, dbs) {
				out = append(out, SecretEnvProblem{Service: s.Name, Reason: "A service cannot have secret environment variables and a keyless (IAM-auth) database binding together yet: its pod runs as one ServiceAccount, and the keyless database identity uses a fixed one. Bind the database with a password, or move the secret variables to another service."})
				break
			}
		}
		seen := map[string]bool{}
		for _, v := range s.SecretEnv {
			switch {
			case !envNameRe.MatchString(v.Name):
				out = append(out, SecretEnvProblem{Service: s.Name, Variable: v.Name, Reason: "An environment variable name is letters, digits and underscores, not starting with a digit."})
			case seen[v.Name]:
				out = append(out, SecretEnvProblem{Service: s.Name, Variable: v.Name, Reason: "The service declares this secret variable twice."})
			case environmentID != "" && v.Ref != SecretEnvRef(store, environmentID, s.Name, v.Name):
				out = append(out, SecretEnvProblem{Service: s.Name, Variable: v.Name, Reason: "Its reference is not this service's own entry in this environment's secret store. Set the value again from the console, which writes the reference for you."})
			}
			seen[v.Name] = true
		}
	}
	return out
}

// String is the problem as one sentence naming the service and, where there is one, the variable.
func (p SecretEnvProblem) String() string {
	if p.Variable == "" {
		return fmt.Sprintf("service %q: %s", p.Service, p.Reason)
	}
	return fmt.Sprintf("service %q, secret variable %s: %s", p.Service, p.Variable, p.Reason)
}
