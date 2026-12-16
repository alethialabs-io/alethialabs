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
// What this does NOT cover, stated so nobody infers it does: the runner fetches the token once, at
// the start of each job, and writes it into the cluster's ArgoCD repository Secret. That in-cluster
// copy is only replaced by the NEXT deploy job. So ArgoCD can re-read git for about 50 minutes after
// a job starts (60 minutes minus at most one refresh interval); an assertion that needs ArgoCD to
// pull from git more than that long after the last deploy job began would see the credential
// expire. The product has the same property for every customer whose console mints installation
// tokens, which is a product question, not a harness one.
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
