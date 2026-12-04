// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestGetGitHubAppStatus_Success(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/github-app/status" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{
			"deployment": "self_hosted",
			"registered": true,
			"name":       "Alethia acme",
			"owner":      "acme",
			"app_id":     "1043218",
			"webhook":    map[string]any{"state": "verified", "checked_at": "2026-12-04T11:04:00Z"},
			"manage_url": "https://alethia.acme.com/acme/~/connectors?connect=github",
		})
	}))

	status, err := client.GetGitHubAppStatus()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !status.Registered || status.AppID == nil || *status.AppID != "1043218" {
		t.Errorf("unexpected status: %+v", status)
	}
	if status.Webhook == nil || status.Webhook.State != "verified" {
		t.Errorf("unexpected webhook: %+v", status.Webhook)
	}
}

func TestGetGitHubAppStatus_ServerError(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "forbidden"})
	}))
	if _, err := client.GetGitHubAppStatus(); err == nil {
		t.Fatal("expected error")
	}
}
