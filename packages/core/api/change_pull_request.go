// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// ChangePullRequest is what opening a change pull request came to (mirrors
// cliChangePullRequestResponse in apps/console/lib/validations/cli-contract.ts).
//
// The staged changes are rendered into the design file by a job (JobID); when it ends, the pull
// request is opened, or the open one updated, from Branch. State is "rendering" while that job runs
// and "opened" when the same staged changes already opened their pull request, which PullRequest
// then names. Created is true when this call queued the render.
type ChangePullRequest struct {
	ProjectID   string                 `json:"project_id"`
	JobID       string                 `json:"job_id"`
	Branch      string                 `json:"branch"`
	Created     bool                   `json:"created"`
	State       string                 `json:"state"`
	PullRequest *ChangePullRequestLink `json:"pull_request"`
}

// ChangePullRequestLink is an opened change pull request. Conflict is where it stands against the
// design file: "none", "base_moved", "component_conflict" or "target_moved".
type ChangePullRequestLink struct {
	Number   int    `json:"number"`
	URL      string `json:"url"`
	Conflict string `json:"conflict"`
}

// The states a change pull request is answered in.
const (
	ChangePullRequestRendering = "rendering"
	ChangePullRequestOpened    = "opened"
)

// OpenChangePullRequest opens, or brings up to date, the change pull request of a git-managed
// project from everything staged in it. project is its name or id. A refusal (nothing staged, not
// synced, a conflict) is an *APIError whose Code names it.
func (c *Client) OpenChangePullRequest(project string) (*ChangePullRequest, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/changes/pull-request", c.baseURL, url.PathEscape(project))
	var resp ChangePullRequest
	if err := c.doPost(endpoint, struct{}{}, &resp); err != nil {
		return nil, fmt.Errorf("failed to open change pull request: %w", err)
	}
	return &resp, nil
}
