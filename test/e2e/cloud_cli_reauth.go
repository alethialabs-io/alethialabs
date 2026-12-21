// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Re-signing a cloud CLI in from a GitHub OIDC token minted NOW, before a CLI call the T2 test makes
// long after the job started. The shell twin, for the sweepers that run in later workflow steps, is
// scripts/e2e/lib/cloud-cli-reauth.sh — keep the two in step.
//
// The nightly signs each CLI in ONCE, at minute 0:
//
//	azure  azure/login gives the az CLI a federated client assertion valid for five minutes, which
//	       the CLI presents again when its access token needs renewing about an hour later. Full bar
//	       run 50857767023 passed every product assertion and went red only because the BYO-IaC
//	       out-of-band mutation, at 18:39, presented an assertion that had expired at 17:40
//	       (AADSTS700024).
//	aws    configure-aws-credentials exports static keys for one `role-duration-seconds: 7200`
//	       session, the role's own ceiling. The full bars so far finished inside an hour; nothing
//	       bounds a leg to two hours.
//
// gcp needs nothing: google-github-actions/auth's external_account config names the
// ACTIONS_ID_TOKEN_REQUEST_URL itself as its credential_source, so gcloud fetches a new GitHub token
// on every exchange. hetzner uses a static API token.
//
// UNTAGGED, so the pure test runs without a build tag, a cloud or credentials
// (cloud_cli_reauth_pure_test.go).
package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"time"
)

const (
	// envAWSReassumeRoleARN opts a job into re-assuming the aws role. Only the nightly sets it, so a
	// local run keeps the developer's own session.
	envAWSReassumeRoleARN = "ALETHIA_E2E_AWS_REASSUME_ROLE_ARN"
	// azureFederatedAudience is the audience Entra ID requires on a federated client assertion.
	azureFederatedAudience = "api://AzureADTokenExchange"
	// awsWebIdentityAudience is the audience configure-aws-credentials mints for, and the e2e role
	// trusts.
	awsWebIdentityAudience = "sts.amazonaws.com"
)

// errNoActionsOIDC means this process cannot mint a GitHub OIDC token: it is not an Actions job
// with `id-token: write`. Callers read it as "nothing to refresh", not as a failure.
var errNoActionsOIDC = errors.New("ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN are unset: not a GitHub Actions job with id-token: write")

// cloudCLIReauth holds what the re-sign-in reads from outside, so the pure test can replace each.
type cloudCLIReauth struct {
	getenv     func(string) string
	setenv     func(string, string) error
	httpClient *http.Client
	// run executes a CLI and returns its stdout. Its error must never carry the argv, which holds a
	// token.
	run func(ctx context.Context, name string, args ...string) ([]byte, error)
}

// defaultCloudCLIReauth is the real environment, a 30-second HTTP client and the real CLIs.
func defaultCloudCLIReauth() cloudCLIReauth {
	return cloudCLIReauth{
		getenv:     os.Getenv,
		setenv:     os.Setenv,
		httpClient: &http.Client{Timeout: 30 * time.Second},
		run: func(ctx context.Context, name string, args ...string) ([]byte, error) {
			cmd := exec.CommandContext(ctx, name, args...)
			cmd.Env = os.Environ()
			out, err := cmd.Output()
			if err != nil {
				return out, fmt.Errorf("%s %s: %w", name, firstArgs(args, 2), err)
			}
			return out, nil
		},
	}
}

// firstArgs returns the first n args joined by spaces: enough to name the subcommand without the
// token that later args carry.
func firstArgs(args []string, n int) string {
	if len(args) < n {
		n = len(args)
	}
	return strings.Join(args[:n], " ")
}

// refreshCloudCLI signs provider's CLI in again from a GitHub OIDC token minted now, using the real
// environment. It returns what it did, for the log; an error means it applied and failed.
func refreshCloudCLI(ctx context.Context, provider string) (string, error) {
	return defaultCloudCLIReauth().refresh(ctx, provider)
}

// refresh dispatches on provider. Clouds whose CLI refreshes on its own, and any job that cannot
// mint a token, are a no-op with an empty description and no error.
func (r cloudCLIReauth) refresh(ctx context.Context, provider string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "azure":
		return r.azure(ctx)
	case "aws":
		return r.aws(ctx)
	}
	return "", nil
}

// githubOIDCToken mints a GitHub OIDC token for audience from the job's token-request endpoint.
func (r cloudCLIReauth) githubOIDCToken(ctx context.Context, audience string) (string, error) {
	base, bearer := r.getenv("ACTIONS_ID_TOKEN_REQUEST_URL"), r.getenv("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
	if base == "" || bearer == "" {
		return "", errNoActionsOIDC
	}
	u, err := url.Parse(base)
	if err != nil {
		return "", fmt.Errorf("parse ACTIONS_ID_TOKEN_REQUEST_URL: %w", err)
	}
	q := u.Query()
	q.Set("audience", audience)
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "bearer "+bearer)
	resp, err := r.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("mint GitHub OIDC token: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", fmt.Errorf("read GitHub OIDC token response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("mint GitHub OIDC token: HTTP %d", resp.StatusCode)
	}
	var parsed struct {
		Value string `json:"value"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("parse GitHub OIDC token response: %w", err)
	}
	if strings.TrimSpace(parsed.Value) == "" {
		return "", errors.New("GitHub OIDC token response carried no value")
	}
	return strings.TrimSpace(parsed.Value), nil
}

// azure signs the az CLI in again as the federated service principal. It mints a token now and
// falls back to AZURE_FEDERATED_TOKEN_FILE, which the nightly's refresher rewrites every 240s.
func (r cloudCLIReauth) azure(ctx context.Context) (string, error) {
	clientID, tenantID := r.getenv("AZURE_CLIENT_ID"), r.getenv("AZURE_TENANT_ID")
	if clientID == "" || tenantID == "" {
		return "", nil
	}
	src := "a freshly minted GitHub OIDC token"
	tok, mintErr := r.githubOIDCToken(ctx, azureFederatedAudience)
	if mintErr != nil {
		tok = ""
		if p := r.getenv("AZURE_FEDERATED_TOKEN_FILE"); p != "" {
			if b, err := os.ReadFile(p); err == nil {
				tok = strings.TrimSpace(string(b))
				src = "the refreshed federated token file"
			}
		}
	}
	if tok == "" {
		if errors.Is(mintErr, errNoActionsOIDC) {
			return "", nil
		}
		return "", fmt.Errorf("no federated token to sign the az CLI in with: %w", mintErr)
	}
	if _, err := r.run(ctx, "az", "login", "--service-principal", "--username", clientID, "--tenant", tenantID,
		"--federated-token", tok, "--allow-no-subscriptions", "--output", "none"); err != nil {
		return "", fmt.Errorf("az login from %s: %w", src, err)
	}
	if sub := r.getenv("ARM_SUBSCRIPTION_ID"); sub != "" {
		if _, err := r.run(ctx, "az", "account", "set", "--subscription", sub); err != nil {
			return "", fmt.Errorf("az account set after re-login: %w", err)
		}
	}
	return "az CLI re-signed-in from " + src, nil
}

// aws re-assumes the e2e role from a token minted now and puts the new session's keys in this
// process's environment, which every later CLI call inherits. AssumeRoleWithWebIdentity is an
// unsigned call, so it succeeds when the exported keys have already expired.
func (r cloudCLIReauth) aws(ctx context.Context) (string, error) {
	role := r.getenv(envAWSReassumeRoleARN)
	if role == "" {
		return "", nil
	}
	tok, err := r.githubOIDCToken(ctx, awsWebIdentityAudience)
	if errors.Is(err, errNoActionsOIDC) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	session := "e2e-" + r.getenv("GITHUB_RUN_ID") + "-reauth"
	out, err := r.run(ctx, "aws", "sts", "assume-role-with-web-identity", "--role-arn", role,
		"--role-session-name", session, "--web-identity-token", tok, "--duration-seconds", "3600", "--output", "json")
	if err != nil {
		return "", err
	}
	var parsed struct {
		Credentials struct {
			AccessKeyID     string `json:"AccessKeyId"`
			SecretAccessKey string `json:"SecretAccessKey"`
			SessionToken    string `json:"SessionToken"`
		} `json:"Credentials"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return "", fmt.Errorf("parse assume-role-with-web-identity output: %w", err)
	}
	c := parsed.Credentials
	if c.AccessKeyID == "" || c.SecretAccessKey == "" || c.SessionToken == "" {
		return "", errors.New("assume-role-with-web-identity returned no credentials")
	}
	maskActionsSecret(r.getenv, c.SecretAccessKey)
	maskActionsSecret(r.getenv, c.SessionToken)
	for k, v := range map[string]string{
		"AWS_ACCESS_KEY_ID":     c.AccessKeyID,
		"AWS_SECRET_ACCESS_KEY": c.SecretAccessKey,
		"AWS_SESSION_TOKEN":     c.SessionToken,
	} {
		if err := r.setenv(k, v); err != nil {
			return "", fmt.Errorf("set %s: %w", k, err)
		}
	}
	return "aws CLI re-assumed the e2e role from a freshly minted GitHub OIDC token", nil
}

// maskActionsSecret announces v to the Actions log masker. Outside Actions it prints nothing,
// because the line would otherwise be the secret in plain text.
func maskActionsSecret(getenv func(string) string, v string) {
	if getenv("GITHUB_ACTIONS") == "true" && v != "" {
		fmt.Fprintf(os.Stdout, "::add-mask::%s\n", v)
	}
}
