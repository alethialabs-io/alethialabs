// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"
)

// The client half of `alethia project delete` (#8877): the preview GET and the delete POST against
// /api/cli/projects/:id/delete, and the control plane's refusals kept as they came — a blocked delete
// keeps its code and its blocker list, which is what the CLI exits 7 on.

func TestPreviewProjectDelete_ReadsTheReferenceToConfirm(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/projects/shop/delete" {
			t.Errorf("%s %s, want GET /api/cli/projects/shop/delete", r.Method, r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"project_id": "p1", "project_name": "shop", "ref": "acme/shop"})
	}))

	got, err := c.PreviewProjectDelete("shop")
	if err != nil {
		t.Fatal(err)
	}
	if *got != (ProjectDeletePreview{ProjectID: "p1", ProjectName: "shop", Ref: "acme/shop"}) {
		t.Errorf("preview = %+v", got)
	}
}

func TestPreviewProjectDelete_KeepsTheBlockerList(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": "shop/prod blocks deleting this project.", "code": "delete_blocked",
			"blockers": []map[string]any{{"kind": "environment", "ref": "shop/prod", "resolve": []string{"destroy", "release"},
				"facts": "47 resources", "reason": "It runs in your cloud."}},
		})
	}))

	_, err := c.PreviewProjectDelete("shop")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Code != CodeDeleteBlocked || len(apiErr.Blockers) != 1 || apiErr.Blockers[0].Ref != "shop/prod" {
		t.Fatalf("err = %v, want the 409 delete_blocked with its list", err)
	}
}

func TestDeleteProject_PostsTheBodyAndDecodesBothAnswers(t *testing.T) {
	isolateConfigDir(t)
	pending := approvalBody(ApprovalStatusPending)["approval"]
	answers := []map[string]any{
		{"status": "approval_required", "approve_path": "/approvals/a1", "approval": pending},
		{"status": "deleted", "project_id": "p1", "project_name": "shop", "approval_id": "a1"},
	}
	var bodies []ProjectDeleteRequest
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPost || r.URL.Path != "/api/cli/projects/shop/delete" {
			t.Errorf("%s %s, want POST /api/cli/projects/shop/delete", r.Method, r.URL.Path)
		}
		var body ProjectDeleteRequest
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(answers[len(bodies)-1])
	}))
	req := ProjectDeleteRequest{Confirm: "acme/shop", Reason: "moved"}

	first, err := c.DeleteProject("shop", req)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status != ProjectDeleteStatusApprovalRequired || first.Approval == nil || first.ApprovePath != "/approvals/a1" {
		t.Errorf("first = %+v", first)
	}
	second, err := c.DeleteProject("shop", req)
	if err != nil {
		t.Fatal(err)
	}
	if second.Status != ProjectDeleteStatusDeleted || second.ProjectName != "shop" || second.ApprovalID == nil || *second.ApprovalID != "a1" {
		t.Errorf("second = %+v", second)
	}
	if len(bodies) != 2 || bodies[0] != req {
		t.Errorf("bodies = %+v, want %+v twice", bodies, req)
	}
}

func TestDeleteProject_KeepsTheControlPlanesRefusal(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "needs project:destroy", "code": "forbidden"})
	}))

	_, err := c.DeleteProject("shop", ProjectDeleteRequest{Confirm: "acme/shop"})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusForbidden || apiErr.Code != "forbidden" {
		t.Fatalf("err = %v, want the 403 forbidden kept", err)
	}
}
