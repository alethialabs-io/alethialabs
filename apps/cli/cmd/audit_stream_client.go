// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// auditStreamClient is the slice of the control-plane client the alethia audit-stream commands call.
//
// apiClient (client.go) embeds it, so EDN-P-audit-stream (#8660) adds its methods here, beside the
// commands that call them, and never edits client.go. Each method is a method of *api.Client,
// written in packages/core/api/audit_stream.go; the compile-time check in client.go holds the two
// together.
type auditStreamClient interface {
	GetAuditStreamStatus() (*api.AuditStreamStatus, error)
	ListAuditStreamDestinations() ([]api.AuditStreamDestination, error)
	CreateAuditStreamDestination(req api.AuditStreamDestinationRequest) (*api.AuditStreamDestination, error)
	UpdateAuditStreamDestination(id string, req api.AuditStreamDestinationRequest) (*api.AuditStreamDestination, error)
	RevalidateAuditStreamDestination(id string) (*api.AuditStreamDestination, error)
	SetAuditStreamDestinationEnabled(id string, enabled bool) (*api.AuditStreamDestination, error)
	DeleteAuditStreamDestination(id string) error
}
