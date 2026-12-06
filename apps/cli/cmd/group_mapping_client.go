// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// groupMappingClient is the slice of the control-plane client the alethia sso groups commands call.
//
// apiClient (client.go) embeds it, so EDN-P-group-mapping (#8658) adds its methods here, beside the
// commands that call them, and never edits client.go. Each method is a method of *api.Client,
// written in packages/core/api/group_mapping.go; the compile-time check in client.go holds the two
// together.
type groupMappingClient interface {
	GetGroupMappingSettings() (*api.GroupMappingSettings, error)
	UpdateGroupMappingSettings(source, claim string) (*api.GroupMappingSettingsUpdated, error)
	ListClaimGroups() ([]api.ClaimGroup, error)
	CreateClaimGroup(ssoProviderID, claimValue, label string) (*api.ClaimGroup, error)
	RenameClaimGroup(id, label string) (*api.ClaimGroup, error)
	DeleteClaimGroup(id string) (*api.ClaimGroupDeleted, error)
	ListGroupMappings() ([]api.GroupMapping, error)
	CreateRoleMapping(source api.GroupMappingSource, role string) (*api.GroupMappingCreated, error)
	DeleteGroupMapping(id string) (*api.GroupMappingDeleted, error)
	PreviewTeamLink(teamID string, source api.GroupMappingSource) (*api.TeamLinkPreview, error)
	LinkTeamToGroup(teamID string, source api.GroupMappingSource, confirmRemovals []string) (*api.TeamLinkResult, error)
	ListGroupMappingScimGroups() ([]api.GroupMappingScimGroup, error)
	ReconcileGroupMappings() (*api.GroupMappingReconcile, error)
	PreviewGroupSourceSwitch(source string) (*api.GroupSourceSwitchPreview, error)
	GetGroupClaimMissing() (*api.GroupClaimMissing, error)
	ListClaimValuesSeen() ([]api.ClaimValueSeen, error)
}
