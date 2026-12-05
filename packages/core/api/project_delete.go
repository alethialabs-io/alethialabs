// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// The client half of deleting a project (#8877; the route is
// apps/console/app/api/cli/projects/[id]/delete/route.ts). The CLI reads the preview first (GET): the
// project and the `org/project` a person types to confirm, or a 409 `delete_blocked` with the blocker
// list while anything blocks the delete. It then sends the typed reference (POST). A person's own
// login deletes directly; a service token, or a request made for an agent, is answered
// ProjectDeleteStatusApprovalRequired with a pending approval a person decides in the console, and the
// same POST made again once it is approved deletes.

// The two outcomes of a project-delete request.
const (
	ProjectDeleteStatusDeleted          = "deleted"
	ProjectDeleteStatusApprovalRequired = "approval_required"
)

// ApprovalOperationDeleteProject is the approval operation a project delete waits under.
const ApprovalOperationDeleteProject = "delete_project"

// ProjectDeletePreview is what the CLI reads before it confirms a project delete.
type ProjectDeletePreview struct {
	ProjectID   string `json:"project_id"`
	ProjectName string `json:"project_name"`
	// Ref is the `org/project` a person types to confirm the delete.
	Ref string `json:"ref"`
}

// ProjectDeleteRequest is the body of a project delete.
type ProjectDeleteRequest struct {
	// Confirm is the typed `org/project`.
	Confirm string `json:"confirm"`
	// Reason is shown to the person who approves a request that waits for one. Optional.
	Reason string `json:"reason,omitempty"`
}

// ProjectDeleteResponse is what a project delete answers: Status is ProjectDeleteStatusDeleted (with
// the ApprovalID it ran under for a credential that needed one) or
// ProjectDeleteStatusApprovalRequired (with the pending Approval and the console path where a person
// decides it).
type ProjectDeleteResponse struct {
	Status      string    `json:"status"`
	ProjectID   string    `json:"project_id,omitempty"`
	ProjectName string    `json:"project_name,omitempty"`
	ApprovalID  *string   `json:"approval_id,omitempty"`
	Approval    *Approval `json:"approval,omitempty"`
	ApprovePath string    `json:"approve_path,omitempty"`
}

// projectDeleteURL is the route both halves of a project delete call.
func (c *Client) projectDeleteURL(project string) string {
	return fmt.Sprintf("%s/cli/projects/%s/delete", c.baseURL, url.PathEscape(project))
}

// PreviewProjectDelete reads what deleting project would ask a person to confirm. A blocked delete
// comes back as an *APIError whose code is delete_blocked and whose Blockers list what blocks it.
func (c *Client) PreviewProjectDelete(project string) (*ProjectDeletePreview, error) {
	var resp ProjectDeletePreview
	if err := c.doGet(c.projectDeleteURL(project), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the project delete: %w", err)
	}
	return &resp, nil
}

// DeleteProject deletes project, or records the approval the delete waits for.
func (c *Client) DeleteProject(project string, body ProjectDeleteRequest) (*ProjectDeleteResponse, error) {
	var resp ProjectDeleteResponse
	if err := c.doPost(c.projectDeleteURL(project), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to delete the project: %w", err)
	}
	return &resp, nil
}
