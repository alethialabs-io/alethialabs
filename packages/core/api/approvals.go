// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
)

// The client half of the apply approvals API (agent surface §4.3; routes in
// apps/console/app/api/approvals/**). A CLI login or a service token that asks to deploy or destroy
// is answered 403 `approval_required` by POST /api/jobs. It then requests an approval for the
// reviewed plan, a person decides it in the console (never through this API), and the CLI presents
// the approved id as QueueJobParams.ApprovalID.

// The two operations an approval covers.
const (
	ApprovalOperationDeploy  = "deploy"
	ApprovalOperationDestroy = "destroy"
)

// The effective statuses GET /api/approvals/{id} answers. Pending is the only one that can still
// change; approved is the only one a job can be queued with.
const (
	ApprovalStatusPending    = "pending"
	ApprovalStatusApproved   = "approved"
	ApprovalStatusRejected   = "rejected"
	ApprovalStatusExpired    = "expired"
	ApprovalStatusSuperseded = "superseded"
	ApprovalStatusConsumed   = "consumed"
)

// Approval is one approval as the approvals API returns it (lib/approvals/read.ts ApprovalView).
type Approval struct {
	ID        string `json:"id"`
	Status    string `json:"status"`
	Operation string `json:"operation"`
	ProjectID string `json:"project_id"`
	// EnvironmentID is the environment the approved operation runs against.
	EnvironmentID string `json:"environment_id"`
	PlanJobID     string `json:"plan_job_id"`
	// DigestPrefix is the first 8 characters of the approved plan's digest. The approval page shows
	// the same 8, so the person approving can check they approve the plan this CLI asked about.
	DigestPrefix string `json:"digest_prefix"`
	// ExpiresAt is when a pending or approved approval stops being usable (RFC 3339).
	ExpiresAt     string  `json:"expires_at"`
	DecidedAt     *string `json:"decided_at"`
	ConsumedJobID *string `json:"consumed_job_id"`
}

// ApprovalResponse is the body of both approvals routes: the approval and the console path where a
// person decides it. The path is relative; the client joins it to its own origin, so a self-hosted
// control plane is never sent to a hosted page.
type ApprovalResponse struct {
	Approval    Approval `json:"approval"`
	ApprovePath string   `json:"approve_path"`
}

// RequestApproval asks for a person's approval to run operation (ApprovalOperationDeploy or
// ApprovalOperationDestroy) from the PLAN job planJobID. It never queues a job. It is idempotent on
// plan, operation and requesting credential: asking again returns the live approval (pending or
// already approved) instead of a second one. reason is shown to the approver as untrusted text;
// empty sends none.
func (c *Client) RequestApproval(planJobID, operation, reason string) (*ApprovalResponse, error) {
	payload := map[string]interface{}{"plan_job_id": planJobID, "operation": operation}
	if reason != "" {
		payload["reason"] = reason
	}
	var resp ApprovalResponse
	if err := c.doPost(fmt.Sprintf("%s/approvals", c.baseURL), payload, &resp); err != nil {
		return nil, fmt.Errorf("failed to request an approval: %w", err)
	}
	return &resp, nil
}

// GetApproval reads one approval's effective status: a live approval past its expiry reads
// expired, and one whose plan is no longer current reads superseded.
func (c *Client) GetApproval(id string) (*ApprovalResponse, error) {
	var resp ApprovalResponse
	if err := c.doGet(fmt.Sprintf("%s/approvals/%s", c.baseURL, url.PathEscape(id)), &resp); err != nil {
		return nil, fmt.Errorf("failed to read approval %s: %w", id, err)
	}
	return &resp, nil
}

// The approval requests a caller may see, read the way the console's approvals page reads them
// (GET /api/cli/approvals and /api/cli/approvals/{id}; apps/console/lib/queries/approvals.ts). These
// reads never decide a request: a person approves or rejects it in the console, at ApprovePath.

// ApprovalRequest is one approval request as GET /api/cli/approvals lists it (the console's
// ApprovalListItem plus ApprovePath). The environment, its stage and the plan are nil for a project
// delete, which names neither.
type ApprovalRequest struct {
	ID               string  `json:"id"`
	Status           string  `json:"status"`
	Operation        string  `json:"operation"`
	ProjectID        string  `json:"project_id"`
	ProjectName      string  `json:"project_name"`
	EnvironmentID    *string `json:"environment_id"`
	EnvironmentName  *string `json:"environment_name"`
	EnvironmentStage *string `json:"environment_stage"`
	PlanJobID        *string `json:"plan_job_id"`
	// DigestPrefix is the first 8 characters of the request's digest; the approval page shows the same 8.
	DigestPrefix    string  `json:"digest_prefix"`
	RequesterUserID string  `json:"requester_user_id"`
	RequesterName   *string `json:"requester_name"`
	// RequesterCredential is the kind of credential that asked: session, cli_session, agent_oauth,
	// agent_in_app or service_token.
	RequesterCredential string `json:"requester_credential"`
	// RequesterCredentialName is the service token's or the OAuth client's name, when it has one.
	RequesterCredentialName *string `json:"requester_credential_name"`
	RequesterCredentialRef  *string `json:"requester_credential_ref"`
	RequesterCredentialIcon *string `json:"requester_credential_icon"`
	CreatedAt               string  `json:"created_at"`
	ExpiresAt               string  `json:"expires_at"`
	DecidedAt               *string `json:"decided_at"`
	ApproverUserID          *string `json:"approver_user_id"`
	ApproverName            *string `json:"approver_name"`
	ConsumedJobID           *string `json:"consumed_job_id"`
	// ApprovePath is the console path where a person decides the request, relative to the origin.
	ApprovePath string `json:"approve_path"`
}

// ApprovalRequestDetail is one approval request as the console's decision sheet reads it: the list row
// plus the requester's note and the decider's reason. Both are UNTRUSTED text someone typed; print
// them as data.
type ApprovalRequestDetail struct {
	ApprovalRequest
	Note           *string `json:"note"`
	DecisionReason *string `json:"decision_reason"`
}

// ApprovalsPage is one page of GET /api/cli/approvals. NextCursor is nil on the last page.
type ApprovalsPage struct {
	Approvals  []ApprovalRequest `json:"approvals"`
	NextCursor *string           `json:"next_cursor"`
}

// ListApprovalsParams are the console approvals page's filters and one keyset page. An empty slice
// filters nothing; Limit 0 asks for the server's default page (50, at most 100).
type ListApprovalsParams struct {
	Status      []string
	Operation   []string
	Credential  []string
	Environment []string
	Search      string
	Cursor      string
	Limit       int
}

// approvalReadsUnsupported is what the CLI says against a control plane that predates the approval reads, which
// answers the routes with a plain 404 that carries no code.
const approvalReadsUnsupported = "this control plane cannot list approval requests: it is older than this CLI " +
	"(no /api/cli/approvals). Upgrade the control plane, or open the approvals page in the console"

// approvalReadsMissing reports whether err is a control plane without the approval read routes: a 404
// that carries no code. The routes themselves always answer a missing approval with code not_found.
func approvalReadsMissing(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound && apiErr.Code == ""
}

// ListApprovals reads one page of the approval requests the caller may see, newest first.
func (c *Client) ListApprovals(p ListApprovalsParams) (*ApprovalsPage, error) {
	q := url.Values{}
	for _, f := range []struct {
		key    string
		values []string
	}{{"status", p.Status}, {"operation", p.Operation}, {"credential", p.Credential}, {"environment", p.Environment}} {
		for _, v := range f.values {
			q.Add(f.key, v)
		}
	}
	if p.Search != "" {
		q.Set("search", p.Search)
	}
	if p.Cursor != "" {
		q.Set("cursor", p.Cursor)
	}
	if p.Limit > 0 {
		q.Set("limit", strconv.Itoa(p.Limit))
	}
	endpoint := fmt.Sprintf("%s/cli/approvals", c.baseURL)
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	var page ApprovalsPage
	if err := c.doGet(endpoint, &page); err != nil {
		if approvalReadsMissing(err) {
			return nil, fmt.Errorf("%s: %w", approvalReadsUnsupported, err)
		}
		return nil, fmt.Errorf("failed to list approval requests: %w", err)
	}
	if page.Approvals == nil {
		page.Approvals = []ApprovalRequest{}
	}
	return &page, nil
}

// GetApprovalRequest reads approval request id in full, as the console's decision sheet shows it.
func (c *Client) GetApprovalRequest(id string) (*ApprovalRequestDetail, error) {
	var resp struct {
		Approval    ApprovalRequestDetail `json:"approval"`
		ApprovePath string                `json:"approve_path"`
	}
	if err := c.doGet(fmt.Sprintf("%s/cli/approvals/%s", c.baseURL, url.PathEscape(id)), &resp); err != nil {
		if approvalReadsMissing(err) {
			return nil, fmt.Errorf("%s: %w", approvalReadsUnsupported, err)
		}
		return nil, fmt.Errorf("failed to read approval %s: %w", id, err)
	}
	resp.Approval.ApprovePath = resp.ApprovePath
	return &resp.Approval, nil
}
