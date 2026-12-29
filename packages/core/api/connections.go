// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// An organization's connections — the `/api/cli/connections` routes, which run the console
// Connectors page's own read and writes — and a person's own connected agents
// (`/api/cli/agent-connections`). These mirror the wire contract in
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
	// CheckedAt is when a cloud account was last verified, passed or failed (ISO 8601); empty
	// otherwise.
	CheckedAt string `json:"checked_at"`
	// LastPassedAt is when a verification of a cloud account last passed (ISO 8601); empty when none
	// is on record.
	LastPassedAt string `json:"last_passed_at"`
}

// connectionsURL is the connections route below the API base.
func (c *Client) connectionsURL() string {
	return fmt.Sprintf("%s/cli/connections", c.baseURL)
}

// ConnectionList is the list answer: the connections, and the organization's Connectors page.
type ConnectionList struct {
	Connections []Connection `json:"connections"`
	// ConnectorsURL is the organization's Connectors page in the console. A connection made in a
	// browser is handed off there with `?connect=<provider>`.
	ConnectorsURL string `json:"connectors_url"`
}

// ListConnections returns every connection of the organization the caller may see. A control plane
// that predates the route answers 404, which the caller can tell apart with errors.As on *APIError.
func (c *Client) ListConnections() ([]Connection, error) {
	list, err := c.ListConnectionsPage()
	if err != nil {
		return nil, err
	}
	return list.Connections, nil
}

// ListConnectionsPage returns the list answer whole, with the Connectors page's address.
func (c *Client) ListConnectionsPage() (*ConnectionList, error) {
	var resp ConnectionList
	if err := c.doGet(c.connectionsURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to list connections: %w", err)
	}
	return &resp, nil
}

// ConnectionConnected is what storing an API-key connector's credential came to. It never carries a
// value.
type ConnectionConnected struct {
	Provider string `json:"provider"`
	// Verified reports whether the provider accepted the credential when it was checked. It is stored
	// either way.
	Verified bool `json:"verified"`
	// Message is the provider's own words when it did not; empty otherwise.
	Message string `json:"message"`
}

// ConnectConnector stores an API-key connector's credential for the organization. fields are the
// catalogue's credential fields by key; secret values travel only in this request body.
func (c *Client) ConnectConnector(slug string, fields map[string]string) (*ConnectionConnected, error) {
	body := struct {
		Slug   string            `json:"slug"`
		Fields map[string]string `json:"fields"`
	}{slug, fields}
	var resp struct {
		Connected *ConnectionConnected `json:"connected"`
	}
	if err := c.doPost(c.connectionsURL(), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to connect %s: %w", slug, err)
	}
	return resp.Connected, nil
}

// ConnectionRenamed is a cloud account after a rename.
type ConnectionRenamed struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// RenameCloudAccount gives a cloud account a new name.
func (c *Client) RenameCloudAccount(id, name string) (*ConnectionRenamed, error) {
	body := struct {
		Name string `json:"name"`
	}{name}
	var resp struct {
		Renamed *ConnectionRenamed `json:"renamed"`
	}
	if err := c.doPatch(c.connectionsURL()+"/"+url.PathEscape(id), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to rename the cloud account: %w", err)
	}
	return resp.Renamed, nil
}

// ConnectionDisconnected is the API-key connector whose stored credential was removed.
type ConnectionDisconnected struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
}

// DisconnectConnector removes an API-key connector's stored credential for the organization.
func (c *Client) DisconnectConnector(id string) (*ConnectionDisconnected, error) {
	var resp struct {
		Disconnected *ConnectionDisconnected `json:"disconnected"`
	}
	if err := c.doDeleteResult(c.connectionsURL()+"/"+url.PathEscape(id), &resp); err != nil {
		return nil, fmt.Errorf("failed to disconnect: %w", err)
	}
	return resp.Disconnected, nil
}

// AgentConnection is one of the caller's own connected agents: an OAuth grant they gave an agent app
// in this organization. It never carries a token.
type AgentConnection struct {
	// ID is the grant's id.
	ID       string `json:"id"`
	ClientID string `json:"client_id"`
	// Name is the app's name, as the console shows it.
	Name string `json:"name"`
	// Verified reports whether the app arrived through its own published metadata document.
	Verified bool     `json:"verified"`
	Scopes   []string `json:"scopes"`
	// ProjectIDs are the projects it may reach; nil means every project in the organization.
	ProjectIDs  []string `json:"project_ids"`
	ConnectedAt string   `json:"connected_at"`
}

// agentConnectionsURL is the connected-agents route below the API base.
func (c *Client) agentConnectionsURL() string {
	return fmt.Sprintf("%s/cli/agent-connections", c.baseURL)
}

// ListAgentConnections returns the caller's own connected agents in the organization.
func (c *Client) ListAgentConnections() ([]AgentConnection, error) {
	var resp struct {
		AgentConnections []AgentConnection `json:"agent_connections"`
	}
	if err := c.doGet(c.agentConnectionsURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to list connected agents: %w", err)
	}
	return resp.AgentConnections, nil
}

// RevokeAgentConnection disconnects one of the caller's own connected agents.
func (c *Client) RevokeAgentConnection(id string) error {
	var resp struct {
		Revoked *struct {
			ID string `json:"id"`
		} `json:"revoked"`
	}
	if err := c.doDeleteResult(c.agentConnectionsURL()+"/"+url.PathEscape(id), &resp); err != nil {
		return fmt.Errorf("failed to disconnect the agent: %w", err)
	}
	return nil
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
