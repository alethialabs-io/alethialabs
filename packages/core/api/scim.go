// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// SCIM provisioning (#8659): the `/api/cli/scim` routes, which run the console's own SCIM reads and
// writes as the token's caller. These mirror the wire contract in
// apps/console/lib/validations/cli-scim.ts; scim_contract_test.go strict-decodes the generated
// fixtures into them.

// ScimStatus is whether the organization can use SCIM provisioning, whether the caller may manage
// it, and the URLs an identity provider is configured with.
type ScimStatus struct {
	Entitled  bool   `json:"entitled"`
	Available bool   `json:"available"`
	CanManage bool   `json:"can_manage"`
	BaseURL   string `json:"base_url"`
	TokenURL  string `json:"token_url"`
}

// ScimCredential is one credential of a connection, as the console lists it. Never the token.
type ScimCredential struct {
	CredentialID string   `json:"credential_id"`
	Status       string   `json:"status"`
	Live         bool     `json:"live"`
	Scopes       []string `json:"scopes"`
	ExpiresAt    string   `json:"expires_at"`
	CreatedAt    string   `json:"created_at"`
	LastUsedAt   *string  `json:"last_used_at"`
	RevokedAt    *string  `json:"revoked_at"`
}

// ScimConnection is one SCIM connection of the organization, with its credentials, newest first.
// Its id is also the OAuth client id of the client-credentials mode.
//
// Name and AuthMode are nil for a connection made before the console stored them; ProvisionedMembers
// is how many active members its identity provider added, who stay members if it is disconnected.
type ScimConnection struct {
	ConnectionID       string           `json:"connection_id"`
	Name               *string          `json:"name"`
	AuthMode           *string          `json:"auth_mode"`
	Status             string           `json:"status"`
	CreatedAt          string           `json:"created_at"`
	CreatedByName      *string          `json:"created_by_name"`
	ProvisionedMembers int              `json:"provisioned_members"`
	DecommissionedAt   *string          `json:"decommissioned_at"`
	Credentials        []ScimCredential `json:"credentials"`
}

// ScimConnectionEvent is one event of a connection's audit record.
// ActorName is who did it, by name or email; nil when they are gone.
type ScimConnectionEvent struct {
	Sequence     int     `json:"sequence"`
	Type         string  `json:"type"`
	ActorID      string  `json:"actor_id"`
	ActorName    *string `json:"actor_name"`
	CredentialID *string `json:"credential_id"`
	CreatedAt    string  `json:"created_at"`
}

// ScimIssuedCredential is a credential the control plane has just issued. Token is the bearer token
// and the OAuth client secret: it is in this answer only, and is never readable again.
// Name and AuthMode are the connection's; AuthMode decides which values the identity provider is given.
type ScimIssuedCredential struct {
	ConnectionID string   `json:"connection_id"`
	Name         *string  `json:"name"`
	AuthMode     *string  `json:"auth_mode"`
	CredentialID string   `json:"credential_id"`
	ExpiresAt    string   `json:"expires_at"`
	Scopes       []string `json:"scopes"`
	Token        string   `json:"token"`
	BaseURL      string   `json:"base_url"`
	TokenURL     string   `json:"token_url"`
}

// ScimCredentialRequest is what a new credential carries: how many days it lives (1 to 365) and its
// scopes. A zero ExpiresInDays and empty Scopes are left out, so the control plane's defaults apply:
// a year, and all four scopes.
type ScimCredentialRequest struct {
	ExpiresInDays int      `json:"expires_in_days,omitempty"`
	Scopes        []string `json:"scopes,omitempty"`
}

// ScimConnectRequest is a new connection: its name (required), its auth mode ("bearer", the default
// when empty, or "oauth" for the Microsoft Entra ID gallery app), and its first credential.
type ScimConnectRequest struct {
	Name     string `json:"name"`
	AuthMode string `json:"auth_mode,omitempty"`
	ScimCredentialRequest
}

// scimURL is the SCIM route at path below the API base.
func (c *Client) scimURL(path string) string {
	return fmt.Sprintf("%s/cli/scim%s", c.baseURL, path)
}

// scimConnectionURL is the route of one connection, at path below it.
func (c *Client) scimConnectionURL(connectionID, path string) string {
	return c.scimURL("/connections/" + url.PathEscape(connectionID) + path)
}

// GetScimStatus returns whether the organization can use SCIM, whether the caller may manage it,
// and the SCIM base URL and OAuth token URL.
func (c *Client) GetScimStatus() (*ScimStatus, error) {
	var resp struct {
		Scim *ScimStatus `json:"scim"`
	}
	if err := c.doGet(c.scimURL(""), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the SCIM status: %w", err)
	}
	return resp.Scim, nil
}

// ListScimConnections returns the organization's SCIM connections that are not decommissioned.
func (c *Client) ListScimConnections() ([]ScimConnection, error) {
	var resp struct {
		Connections []ScimConnection `json:"connections"`
	}
	if err := c.doGet(c.scimURL("/connections"), &resp); err != nil {
		return nil, fmt.Errorf("failed to list SCIM connections: %w", err)
	}
	return resp.Connections, nil
}

// ListScimConnectionEvents returns the newest events of one connection.
func (c *Client) ListScimConnectionEvents(connectionID string) ([]ScimConnectionEvent, error) {
	var resp struct {
		Events []ScimConnectionEvent `json:"events"`
	}
	if err := c.doGet(c.scimConnectionURL(connectionID, "/events"), &resp); err != nil {
		return nil, fmt.Errorf("failed to list the connection's events: %w", err)
	}
	return resp.Events, nil
}

// CreateScimConnection connects an identity provider: a new connection with its first credential.
// The answer carries the token, once.
func (c *Client) CreateScimConnection(req ScimConnectRequest) (*ScimIssuedCredential, error) {
	var resp struct {
		Credential *ScimIssuedCredential `json:"credential"`
	}
	if err := c.doPost(c.scimURL("/connections"), req, &resp); err != nil {
		return nil, fmt.Errorf("failed to create the SCIM connection: %w", err)
	}
	return resp.Credential, nil
}

// IssueScimCredential issues another credential for a connection, for rotation. The answer carries
// the token, once. A connection already holding two live credentials is refused.
func (c *Client) IssueScimCredential(connectionID string, req ScimCredentialRequest) (*ScimIssuedCredential, error) {
	var resp struct {
		Credential *ScimIssuedCredential `json:"credential"`
	}
	if err := c.doPost(c.scimConnectionURL(connectionID, "/credentials"), req, &resp); err != nil {
		return nil, fmt.Errorf("failed to issue the SCIM credential: %w", err)
	}
	return resp.Credential, nil
}

// RevokeScimCredential revokes one credential of a connection, at once.
func (c *Client) RevokeScimCredential(connectionID, credentialID string) error {
	if err := c.doDelete(c.scimConnectionURL(connectionID, "/credentials/"+url.PathEscape(credentialID))); err != nil {
		return fmt.Errorf("failed to revoke the SCIM credential: %w", err)
	}
	return nil
}

// DecommissionScimConnection disconnects an identity provider: the connection and every credential
// of it stop working.
func (c *Client) DecommissionScimConnection(connectionID string) error {
	if err := c.doDelete(c.scimConnectionURL(connectionID, "")); err != nil {
		return fmt.Errorf("failed to disconnect the SCIM connection: %w", err)
	}
	return nil
}
