// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// ProjectModeSwitch is a switch to git still waiting on its pull request or its first sync (mirrors
// the `switch` object of cliProjectManagementResponse in apps/console/lib/validations/cli-contract.ts).
// Reason is set only when Status is "refused".
type ProjectModeSwitch struct {
	Status            string  `json:"status"`
	PullRequestNumber *int    `json:"pull_request_number"`
	Reason            *string `json:"reason"`
}

// ProjectLastSync is a git-managed project's last merge and whether its sync took it.
type ProjectLastSync struct {
	Status            string `json:"status"`
	MergeSHA          string `json:"merge_sha"`
	PullRequestNumber int    `json:"pull_request_number"`
}

// CancelledPullRequest is what a cancel did with the switch's pull request: "closed", "none" (no
// open pull request) or "left_open" (GitHub could not be asked; close it by hand).
type CancelledPullRequest struct {
	Outcome string `json:"outcome"`
	Number  *int   `json:"number"`
}

// ProjectManagement is where a project's design lives (mirrors cliProjectManagementResponse):
// Mode "ui" (the console) or "git" (a file in a repository), the repository, branch and path, a
// switch still waiting, and a git-managed project's last sync.
type ProjectManagement struct {
	ProjectID            string                `json:"project_id"`
	Mode                 string                `json:"mode"`
	Repository           *string               `json:"repository"`
	Branch               *string               `json:"branch"`
	Path                 *string               `json:"path"`
	LastSyncedSHA        *string               `json:"last_synced_sha"`
	Switch               *ProjectModeSwitch    `json:"switch"`
	LastSync             *ProjectLastSync      `json:"last_sync"`
	CancelledPullRequest *CancelledPullRequest `json:"cancelled_pull_request,omitempty"`
}

// ManagementChange is one change of where a project's design lives. Action is "switch_to_git"
// (with Repository as owner/name, Branch and Path), "switch_to_ui" (with Confirm) or
// "cancel_switch".
type ManagementChange struct {
	Action     string `json:"action"`
	Repository string `json:"repository,omitempty"`
	Branch     string `json:"branch,omitempty"`
	Path       string `json:"path,omitempty"`
	Confirm    *bool  `json:"confirm,omitempty"`
}

// SyncRetry is the sync job a retry queued, or found running (mirrors cliSyncRetryResponse).
// Created is false when an attempt of that merge commit was already running.
type SyncRetry struct {
	JobID             string `json:"job_id"`
	Created           bool   `json:"created"`
	MergeSHA          string `json:"merge_sha"`
	PullRequestNumber int    `json:"pull_request_number"`
	Attempt           int    `json:"attempt"`
}

// GetProjectManagement returns where a project's design lives. project is its name or id.
func (c *Client) GetProjectManagement(project string) (*ProjectManagement, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/settings/management", c.baseURL, url.PathEscape(project))
	var resp ProjectManagement
	if err := c.doGet(endpoint, &resp); err != nil {
		return nil, fmt.Errorf("failed to get project management mode: %w", err)
	}
	return &resp, nil
}

// UpdateProjectManagement applies change to a project and returns where its design lives after it.
// project is its name or id.
func (c *Client) UpdateProjectManagement(project string, change ManagementChange) (*ProjectManagement, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/settings/management", c.baseURL, url.PathEscape(project))
	var resp ProjectManagement
	if err := c.doPost(endpoint, change, &resp); err != nil {
		return nil, fmt.Errorf("failed to change project management mode: %w", err)
	}
	return &resp, nil
}

// RetryProjectSync re-runs a project's last failed sync and returns its job. project is its name or id.
func (c *Client) RetryProjectSync(project string) (*SyncRetry, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/sync/retry", c.baseURL, url.PathEscape(project))
	var resp SyncRetry
	if err := c.doPost(endpoint, map[string]string{}, &resp); err != nil {
		return nil, fmt.Errorf("failed to retry project sync: %w", err)
	}
	return &resp, nil
}
