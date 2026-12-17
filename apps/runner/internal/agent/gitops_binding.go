// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"fmt"
	"io"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
)

// The runner's half of the ArgoCD git credential refresher's registration (#9423). The deploy stage
// runs sandboxed without the runner token, so the two console calls are made here, in the parent:
//
//  1. before the stage: register the GitHub App repos ArgoCD reads; the console answers the binding id,
//     audience and ServiceAccount the stage renders the refresher with;
//  2. after the stage: register the cluster's ServiceAccount issuer and PUBLIC keys the stage read, so
//     the console can verify the refresher's projected token.
//
// Neither call can fail the deploy. Without the binding the deploy works exactly as before (the token
// it wrote expires in an hour); a failure is a warning in the job log.

// gitopsBindingRegistrar is the console call both steps use. RunnerAPIClient implements it; a JobAPI
// that does not (a test double) simply registers nothing.
type gitopsBindingRegistrar interface {
	RegisterGitopsBinding(jobID string, req GitopsBindingRequest) (GitopsBinding, error)
}

// registerGitopsBinding is step 1. It returns the binding the stage renders the refresher with, or nil
// when there is no GitHub App repo to renew or the console refused.
func (w *Runner) registerGitopsBinding(jobID string, appRepos []string, stderr io.Writer) *provisioner.GitCredentialRefresher {
	if len(appRepos) == 0 {
		return nil
	}
	reg, ok := w.api.(gitopsBindingRegistrar)
	if !ok {
		return nil
	}
	binding, err := reg.RegisterGitopsBinding(jobID, GitopsBindingRequest{Repos: appRepos})
	if err != nil {
		fmt.Fprintf(stderr, "Warning: the ArgoCD git credential refresher was not registered (%v); the repository token expires in about an hour — re-run the deploy\n", err)
		return nil
	}
	return &provisioner.GitCredentialRefresher{
		BindingID:      binding.BindingID,
		Audience:       binding.Audience,
		ServiceAccount: binding.ServiceAccount,
		ConsoleURL:     refresherConsoleURL(binding.Audience, w.config.AlethiaURL),
		Repos:          appRepos,
	}
}

// gitopsAudienceSuffix is the path the console appends to its public origin to form the audience.
const gitopsAudienceSuffix = "/api/gitops"

// refresherConsoleURL is the console URL the in-cluster refresher calls: the console's own public
// origin, read off the audience it chose (`<origin>/api/gitops`), because the URL this runner reaches
// the console through may be an internal one the cluster cannot. Falls back to the runner's URL.
func refresherConsoleURL(audience, runnerURL string) string {
	if origin, ok := strings.CutSuffix(audience, gitopsAudienceSuffix); ok && origin != "" {
		return origin
	}
	return strings.TrimRight(runnerURL, "/")
}

// completeGitopsBinding is step 2: it reads what the stage's wiring did from result.json and, when the
// refresher was applied, registers the cluster's issuer and public keys. A wiring warning is already
// in the job log (the stage printed it).
func (w *Runner) completeGitopsBinding(jobID string, binding *provisioner.GitCredentialRefresher, workDir string, stderr io.Writer) {
	if binding == nil {
		return
	}
	result, err := readPlanResult(workDir)
	if err != nil || result == nil || result.GitRefresher == nil || !result.GitRefresher.Applied {
		return
	}
	reg, ok := w.api.(gitopsBindingRegistrar)
	if !ok {
		return
	}
	if _, err := reg.RegisterGitopsBinding(jobID, GitopsBindingRequest{
		Repos:  binding.Repos,
		Issuer: result.GitRefresher.Issuer,
		JWKS:   result.GitRefresher.JWKS,
	}); err != nil {
		fmt.Fprintf(stderr, "Warning: the cluster's ServiceAccount keys were not registered (%v); the ArgoCD git credential refresher cannot renew until the next deploy\n", err)
	}
}
