// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"errors"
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
//     the console can verify the refresher's projected token — with the repos the stage actually wired,
//     so the binding names no repo the refresher has no Secret for (#9446). When the stage instead
//     REMOVED the environment's refresher (it wired none), delete the binding (#9446).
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

// gitopsBindingRemover deletes the job environment's binding. RunnerAPIClient implements it; a JobAPI
// that does not (a test double) removes nothing.
type gitopsBindingRemover interface {
	DeleteGitopsBinding(jobID string) error
}

// completeGitopsBinding is step 2: it reads what the stage's wiring did from result.json. When the
// refresher was applied, it registers the cluster's issuer and public keys with the repos it renews;
// when the stage removed the environment's refresher, it deletes the binding. A wiring warning is
// already in the job log (the stage printed it).
func (w *Runner) completeGitopsBinding(jobID string, binding *provisioner.GitCredentialRefresher, workDir string, stderr io.Writer) {
	result, err := readPlanResult(workDir)
	if err != nil || result == nil || result.GitRefresher == nil {
		return
	}
	report := result.GitRefresher
	if report.Removed {
		w.deleteGitopsBinding(jobID, stderr)
		return
	}
	if binding == nil || !report.Applied {
		return
	}
	reg, ok := w.api.(gitopsBindingRegistrar)
	if !ok {
		return
	}
	// The wired repos — a subset of what step 1 registered. A stage that reports none (it cannot apply
	// a refresher without one) keeps step 1's list rather than send an empty one the console refuses.
	repos := report.Repos
	if len(repos) == 0 {
		repos = binding.Repos
	}
	if _, err := reg.RegisterGitopsBinding(jobID, GitopsBindingRequest{
		Repos:  repos,
		Issuer: report.Issuer,
		JWKS:   report.JWKS,
	}); err != nil {
		fmt.Fprintf(stderr, "Warning: the cluster's ServiceAccount keys were not registered (%v); the ArgoCD git credential refresher cannot renew until the next deploy\n", err)
	}
}

// deleteGitopsBinding deletes the environment's binding after the stage removed its refresher, so the
// console mints no further token for that ServiceAccount. A console without the call is not reported
// (there is nothing it could do); any other failure is a warning — the refresher is already gone.
func (w *Runner) deleteGitopsBinding(jobID string, stderr io.Writer) {
	rm, ok := w.api.(gitopsBindingRemover)
	if !ok {
		return
	}
	if err := rm.DeleteGitopsBinding(jobID); err != nil && !errors.Is(err, errGitopsBindingDeleteUnsupported) {
		fmt.Fprintf(stderr, "Warning: the GitOps credential binding was not deleted (%v); it is deleted by the next deploy\n", err)
	}
}
