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

func TestUpdateProjectSwitches_SendsTheSwitchAndDecodesTheAnswer(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPatch || r.URL.Path != "/api/cli/projects/my%20proj/settings" && r.URL.Path != "/api/cli/projects/my proj/settings" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		body, _ := io.ReadAll(r.Body)
		if strings.TrimSpace(string(body)) != `{"rescan_on_push":true}` {
			t.Errorf("unexpected body: %s", body)
		}
		json.NewEncoder(w).Encode(map[string]any{"project_id": "p-1", "rescan_on_push": true})
	}))
	got, err := client.UpdateProjectSwitches("my proj", true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.ProjectID != "p-1" || !got.RescanOnPush {
		t.Errorf("unexpected settings: %+v", got)
	}
}

func TestUpdateProjectSwitches_SendsFalseExplicitly(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.TrimSpace(string(body)) != `{"rescan_on_push":false}` {
			t.Errorf("false must be sent, not omitted: %s", body)
		}
		json.NewEncoder(w).Encode(map[string]any{"project_id": "p-1", "rescan_on_push": false})
	}))
	if _, err := client.UpdateProjectSwitches("p-1", false); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestProjectSwitches_ErrorsAreWrapped(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]any{"error": "Project not found"})
	}))
	if _, err := client.UpdateProjectSwitches("gone", true); err == nil || !strings.Contains(err.Error(), "failed to update project switches") {
		t.Errorf("expected a wrapped update error, got %v", err)
	}
	if _, err := client.GetProjectSwitches("gone"); err == nil || !strings.Contains(err.Error(), "failed to get project switches") {
		t.Errorf("expected a wrapped get error, got %v", err)
	}
}

func TestGetProjectSwitches_Success(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/projects/boutique/settings" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{"project_id": "p-1", "rescan_on_push": true})
	}))
	got, err := client.GetProjectSwitches("boutique")
	if err != nil || !got.RescanOnPush {
		t.Fatalf("unexpected: %+v %v", got, err)
	}
}

func TestContract_ProjectSwitches(t *testing.T) {
	var resp ProjectSwitches
	strictDecode(t, "project_switches.json", &resp)
	assertNoExtraStructKeys(t, "project_switches.json", resp)
}
