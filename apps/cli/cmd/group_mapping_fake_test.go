// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/packages/core/api"

// fakeGroupMapping holds what the in-memory fake answers, and records, for the alethia sso groups
// commands. fakeClient (fake_test.go) embeds it; the fake methods below are on *fakeClient, so they
// can read the shared err field.
type fakeGroupMapping struct {
	gmSettings    *api.GroupMappingSettings
	gmClaimGroups []api.ClaimGroup
	gmScimGroups  []api.GroupMappingScimGroup
	gmMappings    []api.GroupMapping
	gmPreview     *api.TeamLinkPreview
	gmSwitch      *api.GroupSourceSwitchPreview
	gmMissing     *api.GroupClaimMissing
	gmSeen        []api.ClaimValueSeen

	// recorded calls
	gmSetSource    [2]string
	gmCreated      [3]string
	gmRenamed      [2]string
	gmDeletedGroup string
	gmRoleSource   api.GroupMappingSource
	gmRole         string
	gmUnmapped     string
	gmLinked       *gmLinkCall
	gmReconciled   int
	gmSwitchAsked  string
}

// gmLinkCall is one recorded LinkTeamToGroup.
type gmLinkCall struct {
	TeamID   string
	Source   api.GroupMappingSource
	Removals []string
}

func (f *fakeClient) GetGroupMappingSettings() (*api.GroupMappingSettings, error) {
	return f.gmSettings, f.err
}

func (f *fakeClient) UpdateGroupMappingSettings(source, claim string) (*api.GroupMappingSettingsUpdated, error) {
	f.gmSetSource = [2]string{source, claim}
	if f.err != nil {
		return nil, f.err
	}
	return &api.GroupMappingSettingsUpdated{
		Settings:   api.GroupMappingSettings{GroupSource: source, GroupClaim: claim},
		Reconciled: api.GroupMappingReconcile{Members: 3, TeamsAdded: 1},
	}, nil
}

func (f *fakeClient) ListClaimGroups() ([]api.ClaimGroup, error) { return f.gmClaimGroups, f.err }

func (f *fakeClient) CreateClaimGroup(ssoProviderID, claimValue, label string) (*api.ClaimGroup, error) {
	f.gmCreated = [3]string{ssoProviderID, claimValue, label}
	if f.err != nil {
		return nil, f.err
	}
	return &api.ClaimGroup{ID: "cg-new", SsoProviderID: ssoProviderID, ProviderID: "okta", ClaimValue: claimValue, Label: label}, nil
}

func (f *fakeClient) RenameClaimGroup(id, label string) (*api.ClaimGroup, error) {
	f.gmRenamed = [2]string{id, label}
	if f.err != nil {
		return nil, f.err
	}
	return &api.ClaimGroup{ID: id, Label: label, ClaimValue: "v"}, nil
}

func (f *fakeClient) DeleteClaimGroup(id string) (*api.ClaimGroupDeleted, error) {
	f.gmDeletedGroup = id
	if f.err != nil {
		return nil, f.err
	}
	return &api.ClaimGroupDeleted{Deleted: true, MappingsRemoved: 2}, nil
}

func (f *fakeClient) ListGroupMappings() ([]api.GroupMapping, error) { return f.gmMappings, f.err }

func (f *fakeClient) CreateRoleMapping(source api.GroupMappingSource, role string) (*api.GroupMappingCreated, error) {
	f.gmRoleSource, f.gmRole = source, role
	if f.err != nil {
		return nil, f.err
	}
	return &api.GroupMappingCreated{Mapping: api.GroupMapping{ID: "m-new", TargetKind: "role"}}, nil
}

func (f *fakeClient) DeleteGroupMapping(id string) (*api.GroupMappingDeleted, error) {
	f.gmUnmapped = id
	if f.err != nil {
		return nil, f.err
	}
	return &api.GroupMappingDeleted{Deleted: true}, nil
}

func (f *fakeClient) PreviewTeamLink(teamID string, source api.GroupMappingSource) (*api.TeamLinkPreview, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.gmPreview, nil
}

func (f *fakeClient) LinkTeamToGroup(teamID string, source api.GroupMappingSource, confirmRemovals []string) (*api.TeamLinkResult, error) {
	f.gmLinked = &gmLinkCall{TeamID: teamID, Source: source, Removals: confirmRemovals}
	if f.err != nil {
		return nil, f.err
	}
	return &api.TeamLinkResult{Mapping: api.GroupMapping{ID: "m-link", TargetKind: "team"}, Removed: len(confirmRemovals)}, nil
}

func (f *fakeClient) ListGroupMappingScimGroups() ([]api.GroupMappingScimGroup, error) {
	return f.gmScimGroups, f.err
}

func (f *fakeClient) ReconcileGroupMappings() (*api.GroupMappingReconcile, error) {
	f.gmReconciled++
	if f.err != nil {
		return nil, f.err
	}
	return &api.GroupMappingReconcile{Members: 4}, nil
}

func (f *fakeClient) PreviewGroupSourceSwitch(source string) (*api.GroupSourceSwitchPreview, error) {
	f.gmSwitchAsked = source
	if f.err != nil {
		return nil, f.err
	}
	if f.gmSwitch != nil {
		return f.gmSwitch, nil
	}
	from := source
	if f.gmSettings != nil {
		from = f.gmSettings.GroupSource
	}
	return &api.GroupSourceSwitchPreview{From: from, To: source}, nil
}

func (f *fakeClient) GetGroupClaimMissing() (*api.GroupClaimMissing, error) {
	if f.err != nil {
		return nil, f.err
	}
	if f.gmMissing != nil {
		return f.gmMissing, nil
	}
	return &api.GroupClaimMissing{Days: 7}, nil
}

func (f *fakeClient) ListClaimValuesSeen() ([]api.ClaimValueSeen, error) { return f.gmSeen, f.err }
