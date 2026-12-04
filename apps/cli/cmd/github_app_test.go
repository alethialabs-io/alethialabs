// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

func TestRunGitHubAppStatus_Registered(t *testing.T) {
	fc := &fakeClient{githubApp: &api.GitHubAppStatus{
		Deployment: "self_hosted",
		Registered: true,
		Name:       strPtr("Alethia acme"),
		Owner:      strPtr("acme"),
		AppID:      strPtr("1043218"),
		Webhook:    &api.GitHubAppWebhook{State: "verified", CheckedAt: strPtr("2026-12-04T11:04:00Z")},
		ManageURL:  strPtr("https://alethia.acme.com/acme/~/connectors?connect=github"),
	}}
	var out bytes.Buffer
	if err := runGitHubAppStatus(fc, &out, "table"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, want := range []string{"Alethia acme", "1043218", "verified (2026-12-04T11:04:00Z)", "connect=github"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, out.String())
		}
	}
}

func TestRunGitHubAppStatus_JSONIsTheWireObject(t *testing.T) {
	fc := &fakeClient{githubApp: &api.GitHubAppStatus{Deployment: "self_hosted", ManageURL: strPtr("https://alethia.acme.com/acme/~/connectors?connect=github")}}
	var out bytes.Buffer
	if err := runGitHubAppStatus(fc, &out, "json"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(out.Bytes(), &got); err != nil {
		t.Fatalf("not json: %v\n%s", err, out.String())
	}
	if got["registered"] != false || got["manage_url"] == nil {
		t.Errorf("unexpected json: %v", got)
	}
}

func TestRunGitHubAppStatus_NoAppShowsNoAppFields(t *testing.T) {
	fc := &fakeClient{githubApp: &api.GitHubAppStatus{Deployment: "self_hosted"}}
	var out bytes.Buffer
	if err := runGitHubAppStatus(fc, &out, "table"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.Contains(out.String(), "App id") {
		t.Errorf("an unregistered App printed app fields:\n%s", out.String())
	}
}

func TestRunGitHubAppStatus_Error(t *testing.T) {
	fc := &fakeClient{err: errors.New("boom")}
	if err := runGitHubAppStatus(fc, &bytes.Buffer{}, "table"); err == nil {
		t.Fatal("expected error")
	}
}

// The command takes the fatal path when the control plane refuses the read, rather than printing
// an empty card.
func TestGitHubAppStatusCmd_FailsWhenTheControlPlaneRefuses(t *testing.T) {
	credsPath := isolatedHome(t)
	miscRestoreFlagState(t)
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: makeToken(t, time.Now().Add(time.Hour)), RefreshToken: "r"}); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "forbidden"})
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	run := miscTrapExit(t, func(args ...string) error {
		execRootArgs(args)
		return rootCmd.Execute()
	})
	if !run("github", "app", "status") {
		t.Fatal("a refused read did not take the fatal path")
	}
}
