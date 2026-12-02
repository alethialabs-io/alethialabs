// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// ProjectSwitches is a project's own switches (mirrors cliProjectSwitchesResponse in
// apps/console/lib/validations/cli-contract.ts).
//
// RescanOnPush is the opt-in for a re-scan on push: a push to one of the project's source
// repositories re-scans it and opens a re-scan pull request when the inferred stack changed. The
// server still refuses the re-scan for a project that is not git-managed, or on the Hobby plan,
// whatever this says.
type ProjectSwitches struct {
	ProjectID    string `json:"project_id"`
	RescanOnPush bool   `json:"rescan_on_push"`
}

// GetProjectSwitches returns a project's switches. project is its name or id.
func (c *Client) GetProjectSwitches(project string) (*ProjectSwitches, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/settings", c.baseURL, url.PathEscape(project))
	var resp ProjectSwitches
	if err := c.doGet(endpoint, &resp); err != nil {
		return nil, fmt.Errorf("failed to get project switches: %w", err)
	}
	return &resp, nil
}

// UpdateProjectSwitches turns a project's re-scan on push on or off and returns the switches as
// stored. project is its name or id.
func (c *Client) UpdateProjectSwitches(project string, rescanOnPush bool) (*ProjectSwitches, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/settings", c.baseURL, url.PathEscape(project))
	var resp ProjectSwitches
	if err := c.doPatch(endpoint, map[string]bool{"rescan_on_push": rescanOnPush}, &resp); err != nil {
		return nil, fmt.Errorf("failed to update project switches: %w", err)
	}
	return &resp, nil
}
