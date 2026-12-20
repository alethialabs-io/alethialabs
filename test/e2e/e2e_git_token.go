// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The e2e git token: a GitHub App installation token, minted per nightly run, that lives ONE HOUR.
//
// It replaced a long-lived PAT that expired on 2026-12-16 and turned every cloud's floor red at
// once (#9404–#9407). An hour is shorter than a long T2 step (up to 335 minutes), so the nightly
// runs a refresher that re-mints the token into a file every 10 minutes
// (e2e-nightly.yml, step e2e_git_refresh). Everything in this package that needs the token reads
// it through e2eGitToken, so a job that starts late in the run is served a fresh one rather than
// the token minted at minute 0.
//
// The runner fetches the token once, at the start of each job, and writes it into the cluster's
// ArgoCD repository Secrets. In production the in-cluster refresher (#9423) renews those Secrets
// from the console; in T2 it cannot, because the stand-in console registers no credential binding
// and the cluster has no route to it, so the deploy removes the refresher. The T2 test therefore
// renews the Secrets itself from this same token source once the deploy job is done
// (t2_git_cred_renew.go). Before it did, a full-bar run lost ArgoCD's git access an hour after the
// deploy job began (aws, run 50656345595).
package e2e

import (
	"fmt"
	"os"
	"strings"
	"sync"
)

// envArgoGitTokenFile names the file the nightly's refresher re-mints the git token into. Unset on
// the legacy-PAT fallback, on the `templates` dimension, and on every local run.
const envArgoGitTokenFile = "ALETHIA_E2E_GIT_TOKEN_FILE"

// maskedGitTokens remembers which tokens have already been announced to the Actions log masker,
// so each refreshed token is masked exactly once.
var maskedGitTokens sync.Map

// e2eGitToken returns the git token to use NOW: the content of the refreshed token file when
// ALETHIA_E2E_GIT_TOKEN_FILE names a readable, non-empty file, else ALETHIA_E2E_GIT_TOKEN (the
// run's first minted token, or the legacy PAT while the App secrets are unset). The file is
// always at least as fresh as the env value, so it wins whenever it holds anything.
//
// A token read from the FILE is registered with the Actions log masker (`::add-mask::`) the first
// time it is seen: the env value was masked by the step that minted it (or is a repo secret), but
// the refresher's later mints reach no step's output. Only file tokens are announced, so a unit
// test's short fake token in the env can never mask ordinary words across a CI log.
func e2eGitToken() string {
	if p := strings.TrimSpace(os.Getenv(envArgoGitTokenFile)); p != "" {
		if b, err := os.ReadFile(p); err == nil {
			if tok := strings.TrimSpace(string(b)); tok != "" {
				maskGitToken(tok)
				return tok
			}
		}
	}
	return strings.TrimSpace(os.Getenv(envArgoGitToken))
}

// maskGitToken announces tok to the GitHub Actions log masker once per process. Outside Actions it
// does nothing, because the line it prints would otherwise be the token in plain text.
func maskGitToken(tok string) {
	if os.Getenv("GITHUB_ACTIONS") != "true" {
		return
	}
	if _, seen := maskedGitTokens.LoadOrStore(tok, true); !seen {
		fmt.Fprintf(os.Stdout, "::add-mask::%s\n", tok)
	}
}
