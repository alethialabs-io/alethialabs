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

// approvalBody is the approvals API's answer for one approval (apps/console/lib/approvals/read.ts).
func approvalBody(status string) map[string]any {
	return map[string]any{
		"approval": map[string]any{
			"id": "a1", "status": status, "operation": "deploy", "project_id": "p1", "environment_id": "e1",
			"plan_job_id": "j1", "digest_prefix": "a1b2c3d4", "expires_at": "2026-12-01T00:00:00.000Z",
			"decided_at": nil, "consumed_job_id": nil,
		},
		"approve_path": "/approvals/a1",
	}
}

// RequestApproval posts the plan, the operation and the note to /api/approvals, and leaves the note
// out when there is none.
func TestRequestApproval(t *testing.T) {
	isolateConfigDir(t)
	var bodies []map[string]any
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodPost || r.URL.Path != "/api/approvals" {
			t.Errorf("%s %s, want POST /api/approvals", r.Method, r.URL.Path)
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(approvalBody(ApprovalStatusPending))
	}))

	resp, err := c.RequestApproval("j1", ApprovalOperationDeploy, "ship it")
	if err != nil {
		t.Fatal(err)
	}
	if resp.Approval.ID != "a1" || resp.Approval.Status != ApprovalStatusPending || resp.Approval.DigestPrefix != "a1b2c3d4" ||
		resp.ApprovePath != "/approvals/a1" || resp.Approval.DecidedAt != nil {
		t.Errorf("decoded %+v", resp)
	}
	if _, err := c.RequestApproval("j1", ApprovalOperationDestroy, ""); err != nil {
		t.Fatal(err)
	}
	if bodies[0]["plan_job_id"] != "j1" || bodies[0]["operation"] != "deploy" || bodies[0]["reason"] != "ship it" {
		t.Errorf("first body %+v", bodies[0])
	}
	if _, sent := bodies[1]["reason"]; sent || bodies[1]["operation"] != "destroy" {
		t.Errorf("an empty note must not be sent: %+v", bodies[1])
	}
}

// A refusal keeps the control plane's status and code, so the CLI can classify it.
func TestRequestApproval_Refused(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "Plan j1 has not succeeded", "code": "plan_not_approvable"})
	}))
	_, err := c.RequestApproval("j1", ApprovalOperationDeploy, "")
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusConflict || apiErr.Code != "plan_not_approvable" {
		t.Errorf("got %v", err)
	}
}

// GetApproval reads /api/approvals/{id} with the id escaped into one path segment.
func TestGetApproval(t *testing.T) {
	isolateConfigDir(t)
	var gotPath string
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		gotPath = r.URL.EscapedPath()
		if r.URL.Path == "/api/approvals/missing" {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "Approval not found", "code": "not_found"})
			return
		}
		_ = json.NewEncoder(w).Encode(approvalBody(ApprovalStatusApproved))
	}))
	resp, err := c.GetApproval("a1")
	if err != nil || resp.Approval.Status != ApprovalStatusApproved || gotPath != "/api/approvals/a1" {
		t.Errorf("got %+v, %v at %q", resp, err, gotPath)
	}
	if _, err := c.GetApproval("a/b"); err != nil || gotPath != "/api/approvals/a%2Fb" {
		t.Errorf("the id must stay one path segment: %q (%v)", gotPath, err)
	}
	if _, err := c.GetApproval("missing"); err == nil {
		t.Error("a 404 must be an error")
	}
}

// QueueJobFull presents an approval as approval_id, and only when one is set.
func TestQueueJobFull_ApprovalID(t *testing.T) {
	isolateConfigDir(t)
	var bodies []map[string]any
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		_ = json.NewEncoder(w).Encode(map[string]any{"job": map[string]any{"id": "j2", "status": "QUEUED"}})
	}))
	if _, err := c.QueueJobFull(QueueJobParams{JobType: "DEPLOY", PlanJobID: "j1", ApprovalID: "a1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.QueueJobFull(QueueJobParams{JobType: "DEPLOY", PlanJobID: "j1"}); err != nil {
		t.Fatal(err)
	}
	if bodies[0]["approval_id"] != "a1" {
		t.Errorf("the approval was not presented: %+v", bodies[0])
	}
	if _, sent := bodies[1]["approval_id"]; sent {
		t.Errorf("no approval must send no approval_id: %+v", bodies[1])
	}
}

// approvalRequestRow is one row of GET /api/cli/approvals (apps/console/lib/queries/approvals.ts).
func approvalRequestRow() map[string]any {
	return map[string]any{
		"id": "a1", "status": "pending", "operation": "deploy", "project_id": "p1", "project_name": "web",
		"environment_id": "e1", "environment_name": "production", "environment_stage": "production",
		"plan_job_id": "j1", "digest_prefix": "a1b2c3d4", "requester_user_id": "u1", "requester_name": "Ada",
		"requester_credential": "agent_oauth", "requester_credential_name": "Claude Code",
		"requester_credential_ref": "client-1", "requester_credential_icon": nil,
		"created_at": "2026-12-26T10:00:00.000Z", "expires_at": "2026-12-26T11:00:00.000Z",
		"decided_at": nil, "approver_user_id": nil, "approver_name": nil, "consumed_job_id": nil,
	}
}

// ListApprovals sends the filters as repeated parameters with the page, and decodes the page.
func TestListApprovals(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/approvals" {
			t.Errorf("%s %s, want GET /api/cli/approvals", r.Method, r.URL.Path)
		}
		q := r.URL.Query()
		if got := q["status"]; len(got) != 2 || got[0] != "pending" || got[1] != "approved" {
			t.Errorf("status = %v", got)
		}
		if q.Get("operation") != "destroy" || q.Get("search") != "web" || q.Get("cursor") != "c1" || q.Get("limit") != "10" {
			t.Errorf("query = %v", q)
		}
		row := approvalRequestRow()
		row["approve_path"] = "/acme/~/approvals?selected=a1"
		_ = json.NewEncoder(w).Encode(map[string]any{"approvals": []any{row}, "next_cursor": "c2"})
	}))
	page, err := c.ListApprovals(ListApprovalsParams{
		Status: []string{"pending", "approved"}, Operation: []string{"destroy"}, Search: "web", Cursor: "c1", Limit: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Approvals) != 1 || page.NextCursor == nil || *page.NextCursor != "c2" {
		t.Fatalf("decoded %+v", page)
	}
	a := page.Approvals[0]
	if a.ID != "a1" || a.ProjectName != "web" || a.DigestPrefix != "a1b2c3d4" || a.RequesterCredential != "agent_oauth" ||
		a.ApprovePath != "/acme/~/approvals?selected=a1" || a.DecidedAt != nil || a.EnvironmentName == nil {
		t.Errorf("decoded %+v", a)
	}
}

// A bare list sends no query string at all, and an empty page decodes as an empty slice, not nil.
func TestListApprovals_Bare(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery != "" {
			t.Errorf("query = %q, want none", r.URL.RawQuery)
		}
		_, _ = w.Write([]byte(`{"approvals":null,"next_cursor":null}`))
	}))
	page, err := c.ListApprovals(ListApprovalsParams{})
	if err != nil {
		t.Fatal(err)
	}
	if page.Approvals == nil || len(page.Approvals) != 0 || page.NextCursor != nil {
		t.Errorf("decoded %+v", page)
	}
}

// A control plane older than the routes answers a plain 404; both reads say to upgrade it, and keep the
// API error reachable. A 404 the routes themselves answer (code not_found) is a missing approval.
func TestApprovalReads_OlderControlPlane(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/cli/approvals/gone" {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"Approval not found","code":"not_found"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`<html>404</html>`))
	}))
	_, err := c.ListApprovals(ListApprovalsParams{})
	var apiErr *APIError
	if err == nil || !strings.Contains(err.Error(), "Upgrade the control plane") || !errors.As(err, &apiErr) {
		t.Errorf("list against an older control plane: %v", err)
	}
	if _, err := c.GetApprovalRequest("a1"); err == nil || !strings.Contains(err.Error(), "Upgrade the control plane") {
		t.Errorf("get against an older control plane: %v", err)
	}
	_, err = c.GetApprovalRequest("gone")
	if err == nil || strings.Contains(err.Error(), "Upgrade") || !errors.As(err, &apiErr) || apiErr.Code != "not_found" {
		t.Errorf("a missing approval: %v", err)
	}
}

// GetApprovalRequest decodes the sheet's read and lifts approve_path onto the request.
func TestGetApprovalRequest(t *testing.T) {
	isolateConfigDir(t)
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.URL.Path != "/api/cli/approvals/a1" {
			t.Errorf("path %s", r.URL.Path)
		}
		row := approvalRequestRow()
		row["note"] = "ship it"
		row["decision_reason"] = nil
		_ = json.NewEncoder(w).Encode(map[string]any{"approval": row, "approve_path": "/acme/~/approvals?selected=a1"})
	}))
	a, err := c.GetApprovalRequest("a1")
	if err != nil {
		t.Fatal(err)
	}
	if a.ID != "a1" || a.Note == nil || *a.Note != "ship it" || a.DecisionReason != nil || a.ApprovePath != "/acme/~/approvals?selected=a1" {
		t.Errorf("decoded %+v", a)
	}
}
