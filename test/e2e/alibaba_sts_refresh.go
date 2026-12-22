// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Re-exchanging the nightly's fresh Alibaba OIDC token for NEW STS keys, in this process, before a
// late call that runs tofu or the aliyun CLI with the keys from the environment.
//
// The nightly exchanges once, at minute 0, for a session of DurationSeconds 7200 (the role's
// max_session_duration, infra/alibaba-e2e/roles.tf) and exports the six key variables. The T2 step
// may run 335 minutes, and its in-process destroy (teardownT2Cluster) runs at the very end of it —
// with keys that died hours before. The alicloud OpenTofu provider has no OIDC-from-environment path
// unless the template declares an assume_role_with_oidc block (it reads ALIBABA_CLOUD_OIDC_* only as
// that block's defaults), so a token FILE alone cannot authenticate the destroy: the keys themselves
// must be renewed. The nightly keeps the token file fresh (scripts/e2e/oidc-token-file.sh) and names
// it in ALETHIA_E2E_ALIBABA_OIDC_TOKEN_FILE; this reads it and exchanges again.
//
// AWS needs no twin: the nightly gives it a web-identity profile the SDK renews by itself.
//
// UNTAGGED, so the pure test runs without a build tag, a cloud or credentials
// (alibaba_sts_refresh_pure_test.go).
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
	"strings"
	"time"
)

// The harness-private names the nightly exports the token file's coordinates under. Deliberately not
// ALIBABA_CLOUD_*: the alicloud provider reads ALIBABA_CLOUD_ROLE_ARN as an assume_role fallback.
const (
	envAlibabaE2ERoleARN         = "ALETHIA_E2E_ALIBABA_ROLE_ARN"
	envAlibabaE2EOIDCProviderARN = "ALETHIA_E2E_ALIBABA_OIDC_PROVIDER_ARN"
	envAlibabaE2EOIDCTokenFile   = "ALETHIA_E2E_ALIBABA_OIDC_TOKEN_FILE"
	// alibabaSTSEndpoint is the global STS endpoint the nightly's own exchange uses.
	alibabaSTSEndpoint = "https://sts.aliyuncs.com/"
	// alibabaSTSDurationSeconds is the role's max_session_duration.
	alibabaSTSDurationSeconds = 7200
)

// alibabaSTSKeyEnv lists the six variables one exchange fills: the alicloud provider reads the
// ALICLOUD_* trio, the aliyun CLI the ALIBABA_CLOUD_* trio.
var alibabaSTSKeyEnv = [3][2]string{
	{"ALICLOUD_ACCESS_KEY", "ALIBABA_CLOUD_ACCESS_KEY_ID"},
	{"ALICLOUD_SECRET_KEY", "ALIBABA_CLOUD_ACCESS_KEY_SECRET"},
	{"ALICLOUD_SECURITY_TOKEN", "ALIBABA_CLOUD_SECURITY_TOKEN"},
}

// alibabaSTSRefresher holds what the re-exchange reads from outside, so the pure test can replace it.
type alibabaSTSRefresher struct {
	getenv     func(string) string
	setenv     func(string, string) error
	httpClient *http.Client
	endpoint   string
	now        func() time.Time
}

// refreshAlibabaSTS re-exchanges the nightly's fresh token for new keys and sets them in this
// process's environment. It reports what it did; empty with no error means it does not apply (not
// the nightly, or not alibaba).
func refreshAlibabaSTS(ctx context.Context) (string, error) {
	return alibabaSTSRefresher{
		getenv:     os.Getenv,
		setenv:     os.Setenv,
		httpClient: &http.Client{Timeout: 30 * time.Second},
		endpoint:   alibabaSTSEndpoint,
		now:        time.Now,
	}.refresh(ctx)
}

// refresh performs one anonymous AssumeRoleWithOIDC and exports the six key variables. Nothing is
// set unless the exchange returned all three values.
func (r alibabaSTSRefresher) refresh(ctx context.Context) (string, error) {
	role, provider, file := r.getenv(envAlibabaE2ERoleARN), r.getenv(envAlibabaE2EOIDCProviderARN), r.getenv(envAlibabaE2EOIDCTokenFile)
	if role == "" || provider == "" || file == "" {
		return "", nil
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return "", fmt.Errorf("read the refreshed alibaba OIDC token file: %w", err)
	}
	tok := strings.TrimSpace(string(raw))
	if tok == "" {
		return "", errors.New("the refreshed alibaba OIDC token file is empty")
	}
	// The same common parameters as the nightly's own exchange (e2e-nightly.yml, #1582): anonymous,
	// so no signature, but Action/Version/Format/Timestamp are still required.
	form := url.Values{
		"Action":          {"AssumeRoleWithOIDC"},
		"Format":          {"JSON"},
		"Version":         {"2015-04-01"},
		"Timestamp":       {r.now().UTC().Format("2006-01-02T15:04:05Z")},
		"RoleArn":         {role},
		"OIDCProviderArn": {provider},
		"OIDCToken":       {tok},
		"RoleSessionName": {"e2e-" + r.getenv("GITHUB_RUN_ID") + "-refresh"},
		"DurationSeconds": {fmt.Sprint(alibabaSTSDurationSeconds)},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := r.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("AssumeRoleWithOIDC: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", fmt.Errorf("read AssumeRoleWithOIDC response: %w", err)
	}
	var parsed struct {
		Code        string `json:"Code"`
		Message     string `json:"Message"`
		RequestID   string `json:"RequestId"`
		Credentials struct {
			AccessKeyID     string `json:"AccessKeyId"`
			AccessKeySecret string `json:"AccessKeySecret"`
			SecurityToken   string `json:"SecurityToken"`
		} `json:"Credentials"`
	}
	_ = json.Unmarshal(body, &parsed)
	if resp.StatusCode != http.StatusOK {
		// Only Code/Message/RequestId — never the raw body, which can echo the request back.
		return "", fmt.Errorf("AssumeRoleWithOIDC: HTTP %d: %s: %s [RequestId %s]", resp.StatusCode, parsed.Code, parsed.Message, parsed.RequestID)
	}
	c := parsed.Credentials
	vals := [3]string{c.AccessKeyID, c.AccessKeySecret, c.SecurityToken}
	for _, v := range vals {
		if v == "" {
			return "", errors.New("AssumeRoleWithOIDC returned 200 with no credentials")
		}
	}
	for i, v := range vals {
		maskActionsValue(r.getenv, v)
		for _, k := range alibabaSTSKeyEnv[i] {
			if err := r.setenv(k, v); err != nil {
				return "", fmt.Errorf("set %s: %w", k, err)
			}
		}
	}
	return "alibaba STS keys renewed from the refreshed OIDC token file", nil
}

// maskActionsValue announces v to the Actions log masker. Outside Actions it prints nothing, because
// the line would otherwise be the secret in plain text.
func maskActionsValue(getenv func(string) string, v string) {
	if getenv("GITHUB_ACTIONS") == "true" && v != "" {
		fmt.Fprintf(os.Stdout, "::add-mask::%s\n", v)
	}
}
