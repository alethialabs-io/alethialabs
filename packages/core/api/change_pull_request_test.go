// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestOpenChangePullRequest_PostsAndDecodesARender(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPost || r.URL.EscapedPath() != "/api/cli/projects/my%20proj/changes/pull-request" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.EscapedPath())
		}
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "job_id": "j-1", "branch": "alethia/change-p-1-abc",
			"created": true, "state": "rendering", "pull_request": nil,
		})
	}))
	got, err := client.OpenChangePullRequest("my proj")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.JobID != "j-1" || !got.Created || got.State != ChangePullRequestRendering || got.PullRequest != nil {
		t.Errorf("unexpected answer: %+v", got)
	}
}

func TestOpenChangePullRequest_DecodesAnOpenedPullRequest(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "job_id": "j-1", "branch": "b", "created": false, "state": "opened",
			"pull_request": map[string]any{"number": 7, "url": "https://github.com/o/r/pull/7", "conflict": "none"},
		})
	}))
	got, err := client.OpenChangePullRequest("p-1")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.State != ChangePullRequestOpened || got.PullRequest == nil || got.PullRequest.Number != 7 {
		t.Errorf("unexpected answer: %+v", got)
	}
}

func TestOpenChangePullRequest_ARefusalKeepsItsCodeAndHint(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(map[string]any{
			"error": "Nothing is staged in this project.", "code": "nothing_staged", "hint": "Stage a change first.", "kinds": []string{},
		})
	}))
	_, err := client.OpenChangePullRequest("p-1")
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected an *APIError, got %v", err)
	}
	if apiErr.StatusCode != http.StatusConflict || apiErr.Code != "nothing_staged" || apiErr.Hint != "Stage a change first." {
		t.Errorf("unexpected refusal: %+v", apiErr)
	}
	if !strings.Contains(err.Error(), "failed to open change pull request") {
		t.Errorf("expected a wrapped error, got %v", err)
	}
}

func TestContract_ChangePullRequest(t *testing.T) {
	var resp ChangePullRequest
	strictDecode(t, "change_pull_request.json", &resp)
	assertNoExtraStructKeys(t, "change_pull_request.json", resp)
}
