// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// alibabaTokenFetcher mints a keyless Alibaba OIDC assertion. Satisfied by *RunnerAPIClient
// (FetchAlibabaToken); an interface so the activation is unit-testable with a stub.
type alibabaTokenFetcher interface {
	FetchAlibabaToken(jobID string) (string, error)
}

// alibabaRefreshInterval mirrors AWS/Azure: re-mint the ≤10-min assertion into the token file every 5 min
// so the alicloud provider always re-reads a live token when it re-runs AssumeRoleWithOIDC.
const alibabaRefreshInterval = 5 * time.Minute

// ActivateAlibabaOIDC authenticates the runner to Alibaba KEYLESSLY for a `tofu apply`. Alibaba retired the
// platform RAM AccessKey: the alicloud provider does an anonymous **AssumeRoleWithOIDC** itself, reading a
// short-lived assertion from a FILE (ALIBABA_CLOUD_OIDC_TOKEN_FILE) plus the role + OIDC-provider ARNs.
// The provider reads those three only inside an assume_role_with_oidc block, so the env alone is not
// enough: packages/core/cloud/alibaba_provider.go (alibabaOIDCIdentityFromEnv) passes them to the project
// template as tfvars, and the template declares the block when they are set.
// The runner fetches the assertion from the console (the issuer key holder), writes it to the file, and
// sets the env the provider reads — no AccessKey anywhere. Because the provider re-reads the file, a
// background refresher re-mints the assertion every few minutes so applies past the 1h session survive
// (parity with AWS/Azure). cleanup stops the refresher, unsets the vars, and removes the temp file.
func ActivateAlibabaOIDC(ctx context.Context, fetcher alibabaTokenFetcher, roleArn, oidcProviderArn, jobID string) (func(), error) {
	if roleArn == "" || oidcProviderArn == "" {
		return nil, fmt.Errorf("missing Alibaba role_arn or oidc_provider_arn")
	}
	if fetcher == nil {
		return nil, fmt.Errorf("no token fetcher for Alibaba federation")
	}

	token, err := fetcher.FetchAlibabaToken(jobID)
	if err != nil {
		return nil, fmt.Errorf("failed to mint Alibaba OIDC token: %w", err)
	}

	// Per-job DIRECTORY (not a bare /tmp file) so the container sandbox can RO-bind-mount
	// the directory and see the atomic-rename refresh.
	tokenDir, err := os.MkdirTemp("", "alethia-alibaba-*")
	if err != nil {
		return nil, fmt.Errorf("failed to create Alibaba cred dir: %w", err)
	}
	tokenPath := filepath.Join(tokenDir, "oidc-token")
	if err := os.WriteFile(tokenPath, []byte(token), 0o600); err != nil {
		os.RemoveAll(tokenDir)
		return nil, fmt.Errorf("failed to write Alibaba token file: %w", err)
	}

	// The alicloud provider receives these as tfvars for its assume_role_with_oidc block (see the doc
	// comment above). The runner never runs the aliyun CLI, which could not use them alone anyway: it
	// does not read ALIBABA_CLOUD_ROLE_SESSION_NAME (aliyun-cli v3.0.263 config/profile.go:213-223). No ALICLOUD_ACCESS_KEY — clear any stale AK so the OIDC chain is authoritative.
	os.Setenv("ALIBABA_CLOUD_ROLE_ARN", roleArn)
	os.Setenv("ALIBABA_CLOUD_OIDC_PROVIDER_ARN", oidcProviderArn)
	os.Setenv("ALIBABA_CLOUD_OIDC_TOKEN_FILE", tokenPath)
	os.Setenv("ALIBABA_CLOUD_ROLE_SESSION_NAME", "alethia-runner")
	os.Unsetenv("ALICLOUD_ACCESS_KEY")
	os.Unsetenv("ALICLOUD_SECRET_KEY")
	os.Unsetenv("ALICLOUD_SECURITY_TOKEN")

	refreshCtx, cancel := context.WithCancel(ctx)
	go refreshAlibabaToken(refreshCtx, fetcher, tokenPath, alibabaRefreshInterval, jobID)

	cleanup := func() {
		cancel()
		for _, k := range []string{
			"ALIBABA_CLOUD_ROLE_ARN", "ALIBABA_CLOUD_OIDC_PROVIDER_ARN",
			"ALIBABA_CLOUD_OIDC_TOKEN_FILE", "ALIBABA_CLOUD_ROLE_SESSION_NAME",
		} {
			os.Unsetenv(k)
		}
		os.RemoveAll(filepath.Dir(tokenPath))
	}
	return cleanup, nil
}

// refreshAlibabaToken re-mints the OIDC assertion into tokenPath every interval until ctx is cancelled. A
// transient mint failure is left to the next tick — the provider only re-reads the file when it re-assumes
// (roughly hourly) — so a good token is never clobbered by an error.
func refreshAlibabaToken(ctx context.Context, fetcher alibabaTokenFetcher, tokenPath string, interval time.Duration, jobID string) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			token, err := fetcher.FetchAlibabaToken(jobID)
			if err != nil || token == "" {
				continue
			}
			_ = writeTokenFileAtomic(tokenPath, token)
		}
	}
}
