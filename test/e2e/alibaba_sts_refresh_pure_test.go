// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alibaba re-exchange before the in-process destroy (alibaba_sts_refresh.go): the token comes
// from the refreshed FILE, the request carries the anonymous-call common parameters, all six key
// variables are renewed together, and nothing is set on any failure.
//
// UNTAGGED: an httptest server stands in for STS.
package e2e

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// alibabaFixture starts a fake STS and returns the refresher, its env and its set-record.
func alibabaFixture(t *testing.T, status int, body string) (alibabaSTSRefresher, map[string]string, map[string]string, *[]url.Values) {
	t.Helper()
	var seen []url.Values
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if err := req.ParseForm(); err != nil {
			t.Errorf("parse form: %v", err)
		}
		seen = append(seen, req.PostForm)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	file := filepath.Join(t.TempDir(), "oidc-token")
	if err := os.WriteFile(file, []byte("fresh-oidc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		envAlibabaE2ERoleARN:         "acs:ram::1:role/e2e",
		envAlibabaE2EOIDCProviderARN: "acs:ram::1:oidc-provider/gh",
		envAlibabaE2EOIDCTokenFile:   file,
		"GITHUB_RUN_ID":              "7",
	}
	set := map[string]string{}
	r := alibabaSTSRefresher{
		getenv:     func(k string) string { return env[k] },
		setenv:     func(k, v string) error { set[k] = v; return nil },
		httpClient: srv.Client(),
		endpoint:   srv.URL,
		now:        func() time.Time { return time.Date(2026, 12, 21, 18, 39, 15, 0, time.UTC) },
	}
	return r, env, set, &seen
}

// TestRefreshAlibabaSTSRenewsAllSixKeys pins the happy path: the file's token, the anonymous common
// parameters, the role's max duration, and the six variables both consumers read.
func TestRefreshAlibabaSTSRenewsAllSixKeys(t *testing.T) {
	r, _, set, seen := alibabaFixture(t, http.StatusOK,
		`{"Credentials":{"AccessKeyId":"STS.AK","AccessKeySecret":"SK","SecurityToken":"ST"}}`)
	did, err := r.refresh(context.Background())
	if err != nil || did == "" {
		t.Fatalf("refresh = (%q, %v)", did, err)
	}
	if len(*seen) != 1 {
		t.Fatalf("STS called %d times, want 1", len(*seen))
	}
	f := (*seen)[0]
	want := map[string]string{
		"Action": "AssumeRoleWithOIDC", "Format": "JSON", "Version": "2015-04-01",
		"Timestamp": "2026-12-21T18:39:15Z", "RoleArn": "acs:ram::1:role/e2e",
		"OIDCProviderArn": "acs:ram::1:oidc-provider/gh", "OIDCToken": "fresh-oidc",
		"RoleSessionName": "e2e-7-refresh", "DurationSeconds": "7200",
	}
	for k, v := range want {
		if f.Get(k) != v {
			t.Errorf("form %s = %q, want %q", k, f.Get(k), v)
		}
	}
	for _, k := range []string{"Signature", "AccessKeyId", "SignatureNonce"} {
		if f.Has(k) {
			t.Errorf("anonymous call carries %s", k)
		}
	}
	got := map[string]string{
		"ALICLOUD_ACCESS_KEY": "STS.AK", "ALIBABA_CLOUD_ACCESS_KEY_ID": "STS.AK",
		"ALICLOUD_SECRET_KEY": "SK", "ALIBABA_CLOUD_ACCESS_KEY_SECRET": "SK",
		"ALICLOUD_SECURITY_TOKEN": "ST", "ALIBABA_CLOUD_SECURITY_TOKEN": "ST",
	}
	if len(set) != len(got) {
		t.Fatalf("set %d variables, want %d: %v", len(set), len(got), set)
	}
	for k, v := range got {
		if set[k] != v {
			t.Errorf("%s = %q, want %q", k, set[k], v)
		}
	}
}

// TestRefreshAlibabaSTSSetsNothingOnFailure: an STS refusal or an empty 200 leaves the env alone,
// and the error carries the code but not the token.
func TestRefreshAlibabaSTSSetsNothingOnFailure(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{"refused", http.StatusBadRequest, `{"Code":"InvalidParameter.OIDCToken","Message":"expired","RequestId":"r1"}`},
		{"empty 200", http.StatusOK, `{"Credentials":{"AccessKeyId":"AK"}}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, _, set, _ := alibabaFixture(t, tc.status, tc.body)
			_, err := r.refresh(context.Background())
			if err == nil {
				t.Fatal("no error")
			}
			if strings.Contains(err.Error(), "fresh-oidc") {
				t.Fatalf("error carries the token: %v", err)
			}
			if len(set) != 0 {
				t.Fatalf("set %v on a failure", set)
			}
		})
	}
}

// TestRefreshAlibabaSTSIsANoOpOutsideTheNightly: without the harness variables nothing is called.
func TestRefreshAlibabaSTSIsANoOpOutsideTheNightly(t *testing.T) {
	r, env, set, seen := alibabaFixture(t, http.StatusOK, `{}`)
	delete(env, envAlibabaE2EOIDCTokenFile)
	did, err := r.refresh(context.Background())
	if did != "" || err != nil || len(*seen) != 0 || len(set) != 0 {
		t.Fatalf("refresh = (%q, %v), %d calls, set %v — want a silent no-op", did, err, len(*seen), set)
	}
}

// TestRefreshAlibabaSTSRefusesAnEmptyTokenFile: a file that is present but empty is an error, not a
// call with an empty token.
func TestRefreshAlibabaSTSRefusesAnEmptyTokenFile(t *testing.T) {
	r, env, _, seen := alibabaFixture(t, http.StatusOK, `{}`)
	if err := os.WriteFile(env[envAlibabaE2EOIDCTokenFile], nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.refresh(context.Background()); err == nil || len(*seen) != 0 {
		t.Fatalf("err = %v, calls = %d — want an error before any call", err, len(*seen))
	}
}
