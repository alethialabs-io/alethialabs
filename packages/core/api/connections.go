// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// An organization's connections: the `/api/cli/connections` routes, which project the console
// Connectors page's own read. These mirror the wire contract in
// apps/console/lib/validations/cli-connections.ts; connections_contract_test.go strict-decodes the
// generated fixtures into them. No field carries a credential.

// Connection is one connection of the organization: a cloud account, a git sign-in, a GitHub App
// installation, a git bot credential, or an API-key connector.
type Connection struct {
	// ID is the connection's id: a uuid, or `link:<provider>` for the caller's own git sign-in.
	ID string `json:"id"`
	// Kind is cloud, git, registry, chart_repo, secrets, observability or dns.
	Kind string `json:"kind"`
	// Method is cloud_account, git_link, github_app, git_bot or api_key.
	Method string `json:"method"`
	// Provider is the catalogue connector's slug: aws, github, cloudflare.
	Provider string `json:"provider"`
	// ProviderName is the catalogue connector's display name.
	ProviderName string `json:"provider_name"`
	// Label tells this connection apart from another of the same provider. For a cloud account it is
	// the label `--cloud-account` accepts.
	Label string `json:"label"`
	// Name is the name a person gave a cloud account in the console; empty when none.
	Name string `json:"name"`
	// State is connected, degraded, testing, failed, expired, unverified, suspended or pending_owner.
	State string `json:"state"`
	// Detail says why the connection is not connected, in the console's words; empty otherwise.
	Detail string `json:"detail"`
	// MissingPermissions are the provisioning permissions a degraded cloud account lacks.
	MissingPermissions []string `json:"missing_permissions"`
	// Scope is org or personal; empty when unknown.
	Scope string `json:"scope"`
	// CreatedAt is when it was made (ISO 8601); empty when not recorded.
	CreatedAt string `json:"created_at"`
}

// connectionsURL is the connections route below the API base.
func (c *Client) connectionsURL() string {
	return fmt.Sprintf("%s/cli/connections", c.baseURL)
}

// ListConnections returns every connection of the organization the caller may see. A control plane
// that predates the route answers 404, which the caller can tell apart with errors.As on *APIError.
func (c *Client) ListConnections() ([]Connection, error) {
	var resp struct {
		Connections []Connection `json:"connections"`
	}
	if err := c.doGet(c.connectionsURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to list connections: %w", err)
	}
	return resp.Connections, nil
}

// GetConnection returns one connection by its id.
func (c *Client) GetConnection(id string) (*Connection, error) {
	var resp struct {
		Connection *Connection `json:"connection"`
	}
	if err := c.doGet(c.connectionsURL()+"/"+url.PathEscape(id), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the connection: %w", err)
	}
	return resp.Connection, nil
}
