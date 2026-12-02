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
//
// PrPlanEnvironments names the environments that get a candidate plan on a pull request (#8483). nil
// is the default: every environment the pull request changes. The server never stores an empty list.
type ProjectSwitches struct {
	ProjectID          string   `json:"project_id"`
	RescanOnPush       bool     `json:"rescan_on_push"`
	PrPlanEnvironments []string `json:"pr_plan_environments"`
}

// AllPlanEnvironments is the value of pr_plan_environments that plans every changed environment on a
// pull request again.
const AllPlanEnvironments = "all"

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

// UpdatePrPlanEnvironments sets which environments get a candidate plan on a pull request and returns
// the switches as stored. names lists them; nil sends "all", the default. project is its name or id.
// A name the project does not have is refused by the server with code unknown_environment.
func (c *Client) UpdatePrPlanEnvironments(project string, names []string) (*ProjectSwitches, error) {
	endpoint := fmt.Sprintf("%s/cli/projects/%s/settings", c.baseURL, url.PathEscape(project))
	var value any = AllPlanEnvironments
	if names != nil {
		value = names
	}
	var resp ProjectSwitches
	if err := c.doPatch(endpoint, map[string]any{"pr_plan_environments": value}, &resp); err != nil {
		return nil, fmt.Errorf("failed to update project switches: %w", err)
	}
	return &resp, nil
}
