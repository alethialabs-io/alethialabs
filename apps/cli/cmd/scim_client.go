// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// scimClient is the slice of the control-plane client the alethia scim commands call.
//
// apiClient (client.go) embeds it, so EDN-P-scim (#8659) adds its methods here, beside the commands
// that call them, and never edits client.go. Each method is a method of *api.Client, written in
// packages/core/api/scim.go; the compile-time check in client.go holds the two together.
type scimClient interface {
	GetScimStatus() (*api.ScimStatus, error)
	ListScimConnections() ([]api.ScimConnection, error)
	ListScimConnectionEvents(connectionID string) ([]api.ScimConnectionEvent, error)
	CreateScimConnection(req api.ScimCredentialRequest) (*api.ScimIssuedCredential, error)
	IssueScimCredential(connectionID string, req api.ScimCredentialRequest) (*api.ScimIssuedCredential, error)
	RevokeScimCredential(connectionID, credentialID string) error
	DecommissionScimConnection(connectionID string) error
}
