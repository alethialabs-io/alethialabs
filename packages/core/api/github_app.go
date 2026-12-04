// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import "fmt"

// GitHubAppWebhook is the state of the App's webhook (mirrors the `webhook` object of
// githubAppStatusWire in apps/console/lib/validations/cli-contract.ts): State is "verified",
// "pending", "failed" or "unknown"; CheckedAt is set for "verified" and "failed".
type GitHubAppWebhook struct {
	State     string  `json:"state"`
	CheckedAt *string `json:"checked_at"`
}

// GitHubAppStatus is this instance's GitHub App, read-only (mirrors githubAppStatusWire,
// GET /api/cli/github-app/status). Deployment is "hosted" or "self_hosted". Webhook is given to
// instance admins only. ManageURL is the GitHub connector in the console, where an instance admin
// creates the App; it is nil when the instance has no public address set.
type GitHubAppStatus struct {
	Deployment string            `json:"deployment"`
	Registered bool              `json:"registered"`
	Name       *string           `json:"name"`
	Owner      *string           `json:"owner"`
	AppID      *string           `json:"app_id"`
	Webhook    *GitHubAppWebhook `json:"webhook"`
	ManageURL  *string           `json:"manage_url"`
}

// GetGitHubAppStatus reads this instance's GitHub App status. Nothing is created or changed.
func (c *Client) GetGitHubAppStatus() (*GitHubAppStatus, error) {
	endpoint := fmt.Sprintf("%s/cli/github-app/status", c.baseURL)
	var resp GitHubAppStatus
	if err := c.doGet(endpoint, &resp); err != nil {
		return nil, fmt.Errorf("failed to read the GitHub App status: %w", err)
	}
	return &resp, nil
}
