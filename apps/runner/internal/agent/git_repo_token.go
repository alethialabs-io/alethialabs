// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/runner/internal/version"
)

// git-repo-token is the in-cluster ArgoCD git credential refresher (#9423). A GitHub App installation
// token lives one hour, and the deploy writes one into each GitHub repository Secret ArgoCD reads. This
// runs as a Deployment in the argocd namespace (rendered by packages/core/manifests/git_repo_token.go)
// and, for each repo, before its token expires:
//
//  1. reads its projected ServiceAccount token from --token-file (re-read every time: the kubelet
//     rotates it);
//  2. POSTs {binding_id, repo} to <console>/api/gitops/credentials/token with that token as a bearer;
//  3. PATCHES the repo's Secret with the new token, through a 0600 --patch-file.
//
// The console verifies the ServiceAccount token against the cluster keys the deploy recorded, so no
// long-lived credential lives here. The minted token never touches argv and is never logged.
//
// Failures: a retryable answer (console unreachable, GitHub 5xx/429, binding not ready) retries with
// jittered exponential backoff capped at gitRepoRetryCap — the current token is still valid for a
// while. A terminal answer (repo removed from the App, installation suspended, binding gone) slows to
// gitRepoTerminalBackoff: nothing here can fix it, and the console records the reason for the
// environment's Deploy tab. Unlike helm-repo-token, a failed first mint is not fatal: exiting would
// only crash-loop, and the next attempt may succeed.

const (
	// gitRepoRefreshLead is how long before expiry a token is renewed. With GitHub's one-hour tokens
	// that is a renewal at ~40 minutes, leaving 20 minutes of retries before ArgoCD notices.
	gitRepoRefreshLead = 20 * time.Minute
	// gitRepoRetryBase and gitRepoRetryCap bound the retryable backoff.
	gitRepoRetryBase = 5 * time.Second
	gitRepoRetryCap  = 2 * time.Minute
	// gitRepoTerminalBackoff is the wait after a terminal refusal.
	gitRepoTerminalBackoff = 30 * time.Minute
	// gitRepoHTTPTimeout bounds one console request.
	gitRepoHTTPTimeout = 30 * time.Second
	// gitRepoRefreshedAtAnnotation mirrors argocd.RefreshedAtAnnotation.
	gitRepoRefreshedAtAnnotation = "alethia.io/refreshed-at"
)

// gitRepoSecretName is a Kubernetes Secret name.
var gitRepoSecretName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$`)

// gitRepoMint is one minted token.
type gitRepoMint struct {
	Token     string
	Username  string
	ExpiresAt time.Time
}

// gitRepoMintError is a refusal from the console (or a failure to reach it), typed so the loop can
// choose between retrying soon and backing off. It never carries the token or the JWT.
type gitRepoMintError struct {
	Status     int
	Code       string
	Retryable  bool
	RetryAfter time.Duration
}

// Error describes the refusal.
func (e *gitRepoMintError) Error() string {
	if e.Status == 0 {
		return fmt.Sprintf("console unreachable (%s)", e.Code)
	}
	return fmt.Sprintf("console answered %d %s", e.Status, e.Code)
}

// gitRepoMinter mints a token for one repo. Swappable in tests.
type gitRepoMinter func(ctx context.Context, repo string) (gitRepoMint, error)

// gitRepoPatcher writes a token into one repository Secret. Swappable in tests.
type gitRepoPatcher func(ctx context.Context, namespace, secret, username, password string, at time.Time) error

// gitRepoSecretFlags collects repeated --secret <repo>=<secret name> flags.
type gitRepoSecretFlags map[string]string

// String renders the flag for usage text.
func (f gitRepoSecretFlags) String() string { return fmt.Sprintf("%d repo(s)", len(f)) }

// Set parses one <repo>=<secret> pair. The split is on the LAST '=', since a Secret name has none.
func (f gitRepoSecretFlags) Set(v string) error {
	i := strings.LastIndex(v, "=")
	if i <= 0 || i == len(v)-1 {
		return fmt.Errorf("--secret wants <repo URL>=<secret name>")
	}
	repo, name := v[:i], v[i+1:]
	if !gitRepoSecretName.MatchString(name) {
		return fmt.Errorf("--secret: %q is not a Secret name", name)
	}
	f[repo] = name
	return nil
}

// RunGitRepoToken parses the git-repo-token flags and runs the refresh loop until the context is
// cancelled. Invoked as a subcommand from main (the refresher Deployment's entrypoint). Every flag is
// required: a half-specified refresher dies at startup instead of calling the wrong console.
func RunGitRepoToken(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("git-repo-token", flag.ContinueOnError)
	bindingID := fs.String("binding-id", "", "the GitOps credential binding id")
	consoleURL := fs.String("console-url", "", "the console's base URL")
	tokenFile := fs.String("token-file", "", "the projected ServiceAccount token file")
	namespace := fs.String("namespace", "argocd", "namespace of the repository Secrets")
	once := fs.Bool("once", false, "renew every repo once and exit")
	secrets := gitRepoSecretFlags{}
	fs.Var(secrets, "secret", "<repo URL>=<Secret name>, repeatable")
	if err := fs.Parse(args); err != nil {
		return err
	}
	switch {
	case *bindingID == "":
		return fmt.Errorf("git-repo-token: --binding-id is required")
	case !strings.HasPrefix(*consoleURL, "https://") && !strings.HasPrefix(*consoleURL, "http://"):
		return fmt.Errorf("git-repo-token: --console-url must be an http(s) URL")
	case *tokenFile == "":
		return fmt.Errorf("git-repo-token: --token-file is required")
	case len(secrets) == 0:
		return fmt.Errorf("git-repo-token: at least one --secret is required")
	}
	client := &http.Client{Timeout: gitRepoHTTPTimeout}
	mint := httpGitRepoMinter(client, strings.TrimRight(*consoleURL, "/"), *bindingID, *tokenFile)
	return runGitRepoTokenLoop(ctx, secrets, *namespace, mint, patchGitRepoSecret, *once, os.Stderr)
}

// httpGitRepoMinter calls the console's token route, reading the ServiceAccount token file on every
// call.
func httpGitRepoMinter(client *http.Client, consoleURL, bindingID, tokenFile string) gitRepoMinter {
	return func(ctx context.Context, repo string) (gitRepoMint, error) {
		raw, err := os.ReadFile(tokenFile)
		if err != nil || len(bytes.TrimSpace(raw)) == 0 {
			return gitRepoMint{}, &gitRepoMintError{Code: "token_file_unreadable", Retryable: true}
		}
		body, _ := json.Marshal(map[string]string{"binding_id": bindingID, "repo": repo}) // two strings always marshal
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, consoleURL+"/api/gitops/credentials/token", bytes.NewReader(body))
		if err != nil {
			return gitRepoMint{}, &gitRepoMintError{Code: "bad_request", Retryable: false}
		}
		req.Header.Set("Authorization", "Bearer "+string(bytes.TrimSpace(raw)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "runner/"+version.Version+" git-repo-token")
		resp, err := client.Do(req)
		if err != nil {
			return gitRepoMint{}, &gitRepoMintError{Code: "network", Retryable: true}
		}
		defer resp.Body.Close()
		limited := io.LimitReader(resp.Body, 16*1024)
		if resp.StatusCode == http.StatusOK {
			var ok struct {
				Token     string    `json:"token"`
				Username  string    `json:"username"`
				ExpiresAt time.Time `json:"expires_at"`
			}
			if err := json.NewDecoder(limited).Decode(&ok); err != nil || ok.Token == "" {
				return gitRepoMint{}, &gitRepoMintError{Status: resp.StatusCode, Code: "malformed_answer", Retryable: true}
			}
			if ok.Username == "" {
				ok.Username = "x-access-token"
			}
			return gitRepoMint{Token: ok.Token, Username: ok.Username, ExpiresAt: ok.ExpiresAt}, nil
		}
		var refusal struct {
			Code       string `json:"code"`
			Retryable  *bool  `json:"retryable"`
			RetryAfter int    `json:"retry_after"`
		}
		_ = json.NewDecoder(limited).Decode(&refusal)
		e := &gitRepoMintError{Status: resp.StatusCode, Code: refusal.Code}
		if e.Code == "" {
			e.Code = "unknown"
		}
		if refusal.Retryable != nil {
			e.Retryable = *refusal.Retryable
		} else {
			// No typed answer (a proxy in front of the console, an older console): server errors and
			// throttling are worth retrying; anything else is not.
			e.Retryable = resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests
		}
		if refusal.RetryAfter > 0 {
			e.RetryAfter = time.Duration(refusal.RetryAfter) * time.Second
		}
		return gitRepoMint{}, e
	}
}

// gitRepoBackoff is how long to wait after the `attempt`-th consecutive failure (0-based): terminal
// refusals wait gitRepoTerminalBackoff; anything else backs off exponentially from gitRepoRetryBase,
// capped at gitRepoRetryCap, with ±20% jitter, and never sooner than a stated Retry-After.
func gitRepoBackoff(err error, attempt int, jitter func() float64) time.Duration {
	var me *gitRepoMintError
	if errors.As(err, &me) && !me.Retryable {
		return gitRepoTerminalBackoff
	}
	d := gitRepoRetryBase
	for i := 0; i < attempt && d < gitRepoRetryCap; i++ {
		d *= 2
	}
	if d > gitRepoRetryCap {
		d = gitRepoRetryCap
	}
	d = time.Duration(float64(d) * (0.8 + 0.4*jitter()))
	if me != nil && me.RetryAfter > d {
		d = me.RetryAfter
	}
	return d
}

// gitRepoNextRenewal is when a token expiring at exp is renewed: gitRepoRefreshLead before, and not
// sooner than tokenRefreshFloor from now.
func gitRepoNextRenewal(exp, now time.Time) time.Time {
	at := exp.Add(-gitRepoRefreshLead)
	if floor := now.Add(tokenRefreshFloor); at.Before(floor) {
		return floor
	}
	return at
}

// runGitRepoTokenLoop renews every repo when it is due, then sleeps until the next one is. Each repo
// keeps its own schedule and failure count, so one repo's refusal does not delay another's renewal.
// With once, every repo is renewed one time and the first failure is returned.
func runGitRepoTokenLoop(ctx context.Context, secrets map[string]string, namespace string, mint gitRepoMinter, patch gitRepoPatcher, once bool, logw io.Writer) error {
	repos := make([]string, 0, len(secrets))
	for repo := range secrets {
		repos = append(repos, repo)
	}
	sort.Strings(repos)
	next := map[string]time.Time{}
	failures := map[string]int{}
	for {
		now := time.Now()
		var firstErr error
		for _, repo := range repos {
			if next[repo].After(now) {
				continue
			}
			secret := secrets[repo]
			m, err := mint(ctx, repo)
			if err == nil {
				err = patch(ctx, namespace, secret, m.Username, m.Token, now)
			}
			if err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				wait := gitRepoBackoff(err, failures[repo], rand.Float64)
				failures[repo]++
				next[repo] = now.Add(wait)
				fmt.Fprintf(logw, "git-repo-token: renewing %s failed: %v; retrying in %s\n", secret, err, wait.Round(time.Second))
				if firstErr == nil {
					firstErr = fmt.Errorf("git-repo-token: renew %s: %w", secret, err)
				}
				continue
			}
			failures[repo] = 0
			next[repo] = gitRepoNextRenewal(m.ExpiresAt, now)
			fmt.Fprintf(logw, "git-repo-token: renewed %s; next renewal at %s\n", secret, next[repo].UTC().Format(time.RFC3339))
		}
		if once {
			return firstErr
		}
		earliest := time.Time{}
		for _, repo := range repos {
			if earliest.IsZero() || next[repo].Before(earliest) {
				earliest = next[repo]
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-refreshTimer(time.Until(earliest)):
		}
	}
}

// gitRepoPatchJSON is the merge patch that updates a repository Secret's username, password and
// refreshed-at annotation. The credential is base64'd into the Secret data; the Secret's type and url
// are never touched.
func gitRepoPatchJSON(username, password string, at time.Time) string {
	patch := map[string]any{
		"metadata": map[string]any{
			"annotations": map[string]string{gitRepoRefreshedAtAnnotation: at.UTC().Format(time.RFC3339)},
		},
		"data": map[string]string{
			"username": base64.StdEncoding.EncodeToString([]byte(username)),
			"password": base64.StdEncoding.EncodeToString([]byte(password)),
		},
	}
	b, _ := json.Marshal(patch) // a closed map of strings always marshals
	return string(b)
}

// patchGitRepoSecret patches one repository Secret with `kubectl patch --patch-file`: the token stays
// in a 0600 temp file, never on argv (readable through /proc) and never in the logs. kubectl uses the
// pod's ServiceAccount, whose Role allows get+patch on exactly the Secrets this refresher renews.
func patchGitRepoSecret(ctx context.Context, namespace, name, username, password string, at time.Time) error {
	tmp, err := os.CreateTemp("", "gitrepopatch-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(gitRepoPatchJSON(username, password, at)); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, "kubectl", "patch", "secret", name,
		"-n", namespace, "--type", "merge", "--patch-file", tmp.Name())
	cmd.Stdout = io.Discard
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("kubectl patch failed: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
