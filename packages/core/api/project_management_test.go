// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestUpdateProjectManagement_SendsTheChangeAndDecodesTheAnswer(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPost || r.URL.Path != "/api/cli/projects/boutique/settings/management" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		body, _ := io.ReadAll(r.Body)
		want := `{"action":"switch_to_git","repository":"acme/shop","branch":"main","path":"alethia.yaml"}`
		if strings.TrimSpace(string(body)) != want {
			t.Errorf("unexpected body: %s", body)
		}
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "mode": "ui", "repository": "acme/shop", "branch": "main", "path": "alethia.yaml",
			"last_synced_sha": nil, "switch": map[string]any{"status": "opening_pull_request", "pull_request_number": nil, "reason": nil},
			"last_sync": nil,
		})
	}))
	got, err := client.UpdateProjectManagement("boutique", ManagementChange{Action: "switch_to_git", Repository: "acme/shop", Branch: "main", Path: "alethia.yaml"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Mode != "ui" || got.Switch == nil || got.Switch.Status != "opening_pull_request" || *got.Repository != "acme/shop" {
		t.Errorf("unexpected state: %+v", got)
	}
}

func TestUpdateProjectManagement_SendsConfirmOnlyWhenSet(t *testing.T) {
	var bodies []string
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		bodies = append(bodies, strings.TrimSpace(string(body)))
		json.NewEncoder(w).Encode(map[string]any{"project_id": "p-1", "mode": "ui"})
	}))
	yes := true
	if _, err := client.UpdateProjectManagement("p-1", ManagementChange{Action: "switch_to_ui", Confirm: &yes}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if _, err := client.UpdateProjectManagement("p-1", ManagementChange{Action: "cancel_switch"}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if bodies[0] != `{"action":"switch_to_ui","confirm":true}` || bodies[1] != `{"action":"cancel_switch"}` {
		t.Errorf("unexpected bodies: %v", bodies)
	}
}

func TestGetProjectManagement_Success(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/projects/boutique/settings/management" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "mode": "git", "last_sync": map[string]any{"status": "failed", "merge_sha": "abc", "pull_request_number": 7},
		})
	}))
	got, err := client.GetProjectManagement("boutique")
	if err != nil || got.Mode != "git" || got.LastSync == nil || got.LastSync.Status != "failed" || got.LastSync.PullRequestNumber != 7 {
		t.Fatalf("unexpected: %+v %v", got, err)
	}
}

func TestRetryProjectSync_Success(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/cli/projects/boutique/sync/retry" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{"job_id": "j-1", "created": true, "merge_sha": "abc", "pull_request_number": 7, "attempt": 1})
	}))
	got, err := client.RetryProjectSync("boutique")
	if err != nil || got.JobID != "j-1" || !got.Created || got.Attempt != 1 {
		t.Fatalf("unexpected: %+v %v", got, err)
	}
}

func TestProjectManagement_ErrorsAreWrapped(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(map[string]any{"error": "Nothing to retry", "code": "nothing_failed"})
	}))
	if _, err := client.RetryProjectSync("p"); err == nil || !strings.Contains(err.Error(), "failed to retry project sync") {
		t.Errorf("expected a wrapped retry error, got %v", err)
	}
	if _, err := client.GetProjectManagement("p"); err == nil || !strings.Contains(err.Error(), "failed to get project management mode") {
		t.Errorf("expected a wrapped get error, got %v", err)
	}
	if _, err := client.UpdateProjectManagement("p", ManagementChange{Action: "cancel_switch"}); err == nil || !strings.Contains(err.Error(), "failed to change project management mode") {
		t.Errorf("expected a wrapped update error, got %v", err)
	}
}

func TestContract_ProjectManagement(t *testing.T) {
	var resp ProjectManagement
	strictDecode(t, "project_management.json", &resp)
	assertNoExtraStructKeys(t, "project_management.json", resp)
}

func TestContract_SyncRetry(t *testing.T) {
	var resp SyncRetry
	strictDecode(t, "sync_retry.json", &resp)
	assertNoExtraStructKeys(t, "sync_retry.json", resp)
}
