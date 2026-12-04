// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
)

// IdP group mappings (#8658): the `/api/cli/group-mapping` routes, which run the console's own
// group-mapping reads and writes as the token's caller. These mirror the wire contract in
// apps/console/lib/validations/cli-group-mapping.ts; group_mapping_contract_test.go strict-decodes the
// generated fixtures into them.

// GroupMappingProvider is one of the organization's SSO providers, which claim groups belong to.
type GroupMappingProvider struct {
	ID         string `json:"id"`
	ProviderID string `json:"provider_id"`
	Type       string `json:"type"`
}

// GroupMappingSettings is the organization's group source and claim, and what the commands need
// around them: whether the plan includes group mapping and whether the caller may change it.
type GroupMappingSettings struct {
	Entitled    bool                   `json:"entitled"`
	CanManage   bool                   `json:"can_manage"`
	GroupSource string                 `json:"group_source"`
	GroupClaim  string                 `json:"group_claim"`
	Providers   []GroupMappingProvider `json:"providers"`
}

// ClaimGroup is a value one of the organization's SSO providers sends in its group claim.
type ClaimGroup struct {
	ID              string `json:"id"`
	SsoProviderID   string `json:"sso_provider_id"`
	ProviderID      string `json:"provider_id"`
	ClaimValue      string `json:"claim_value"`
	Label           string `json:"label"`
	ObservedMembers int    `json:"observed_members"`
	CreatedAt       string `json:"created_at"`
}

// GroupMapping is a mapping: the group it reads (a claim group or a SCIM group) and the team or the
// member role it grants. The arm that does not apply is nil.
type GroupMapping struct {
	ID         string  `json:"id"`
	SourceKind string  `json:"source_kind"`
	SourceID   string  `json:"source_id"`
	SourceName *string `json:"source_name"`
	ClaimValue *string `json:"claim_value"`
	TargetKind string  `json:"target_kind"`
	TeamID     *string `json:"team_id"`
	TeamName   *string `json:"team_name"`
	Role       *string `json:"role"`
	CreatedAt  string  `json:"created_at"`
}

// GroupMappingScimGroup is a group the identity provider pushed over SCIM for the organization.
type GroupMappingScimGroup struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

// GroupMappingReconcile is what re-applying the mappings changed, summed over the members reconciled.
type GroupMappingReconcile struct {
	Members      int `json:"members"`
	TeamsAdded   int `json:"teams_added"`
	TeamsRemoved int `json:"teams_removed"`
	RolesSet     int `json:"roles_set"`
}

// TeamLinkPerson is a person the link-team preview names.
type TeamLinkPerson struct {
	UserID string  `json:"user_id"`
	Name   *string `json:"name"`
	Email  string  `json:"email"`
}

// TeamLinkPreview is what linking a team to a group would change.
type TeamLinkPreview struct {
	TeamID        string           `json:"team_id"`
	AlreadyLinked bool             `json:"already_linked"`
	WouldRemove   []TeamLinkPerson `json:"would_remove"`
	WouldAdd      []TeamLinkPerson `json:"would_add"`
}

// GroupMappingSettingsUpdated is a settings change's answer: the settings as saved, the SAML
// providers whose attribute mapping now carries the claim, and what applying it changed.
type GroupMappingSettingsUpdated struct {
	Settings             GroupMappingSettings  `json:"settings"`
	SamlProvidersUpdated int                   `json:"saml_providers_updated"`
	Reconciled           GroupMappingReconcile `json:"reconciled"`
}

// ClaimGroupDeleted is a claim group delete's answer: how many mappings that read it were undone.
type ClaimGroupDeleted struct {
	Deleted         bool `json:"deleted"`
	MappingsRemoved int  `json:"mappings_removed"`
}

// GroupMappingCreated is a role mapping's answer: the mapping, and what applying it changed.
type GroupMappingCreated struct {
	Mapping    GroupMapping          `json:"mapping"`
	Reconciled GroupMappingReconcile `json:"reconciled"`
}

// GroupMappingDeleted is a mapping delete's answer: what undoing it changed.
type GroupMappingDeleted struct {
	Deleted bool                  `json:"deleted"`
	Undone  GroupMappingReconcile `json:"undone"`
}

// TeamLinkResult is a link's answer: the mapping, who was taken off the team, and what was applied.
type TeamLinkResult struct {
	Mapping    GroupMapping          `json:"mapping"`
	Removed    int                   `json:"removed"`
	Reconciled GroupMappingReconcile `json:"reconciled"`
}

// GroupMappingSource names the group a mapping reads: exactly one of a claim group and a SCIM group.
type GroupMappingSource struct {
	ClaimGroupID string `json:"claim_group_id,omitempty"`
	ScimGroupID  string `json:"scim_group_id,omitempty"`
}

// groupMappingURL is the group-mapping route at path below the API base.
func (c *Client) groupMappingURL(path string) string {
	return fmt.Sprintf("%s/cli/group-mapping%s", c.baseURL, path)
}

// doDeleteResult is doDelete for a route that answers a body worth reading.
func (c *Client) doDeleteResult(endpoint string, result interface{}) error {
	req, err := http.NewRequest(http.MethodDelete, endpoint, nil)
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}
	c.setAuthHeaders(req)
	resp, err := c.send(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return responseError(resp)
	}
	return json.NewDecoder(resp.Body).Decode(result)
}

// GetGroupMappingSettings returns the organization's group source and claim, and its SSO providers.
func (c *Client) GetGroupMappingSettings() (*GroupMappingSettings, error) {
	var resp struct {
		Settings *GroupMappingSettings `json:"settings"`
	}
	if err := c.doGet(c.groupMappingURL(""), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the group-mapping settings: %w", err)
	}
	return resp.Settings, nil
}

// UpdateGroupMappingSettings sets the group source (none, scim, sso_claim) and the claim read when
// it is sso_claim, and applies it to every active member.
func (c *Client) UpdateGroupMappingSettings(source, claim string) (*GroupMappingSettingsUpdated, error) {
	body := map[string]string{"group_source": source, "group_claim": claim}
	var resp GroupMappingSettingsUpdated
	if err := c.doPut(c.groupMappingURL(""), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to update the group-mapping settings: %w", err)
	}
	return &resp, nil
}

// ListClaimGroups returns the organization's claim groups.
func (c *Client) ListClaimGroups() ([]ClaimGroup, error) {
	var resp struct {
		ClaimGroups []ClaimGroup `json:"claim_groups"`
	}
	if err := c.doGet(c.groupMappingURL("/claim-groups"), &resp); err != nil {
		return nil, fmt.Errorf("failed to list claim groups: %w", err)
	}
	return resp.ClaimGroups, nil
}

// CreateClaimGroup adds a claim group: value is matched exactly as the provider sends it.
func (c *Client) CreateClaimGroup(ssoProviderID, claimValue, label string) (*ClaimGroup, error) {
	body := map[string]string{"sso_provider_id": ssoProviderID, "claim_value": claimValue, "label": label}
	var resp struct {
		ClaimGroup *ClaimGroup `json:"claim_group"`
	}
	if err := c.doPost(c.groupMappingURL("/claim-groups"), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to add the claim group: %w", err)
	}
	return resp.ClaimGroup, nil
}

// RenameClaimGroup changes a claim group's label; its value never changes.
func (c *Client) RenameClaimGroup(id, label string) (*ClaimGroup, error) {
	var resp struct {
		ClaimGroup *ClaimGroup `json:"claim_group"`
	}
	if err := c.doPatch(c.groupMappingURL("/claim-groups/"+url.PathEscape(id)), map[string]string{"label": label}, &resp); err != nil {
		return nil, fmt.Errorf("failed to rename the claim group: %w", err)
	}
	return resp.ClaimGroup, nil
}

// DeleteClaimGroup deletes a claim group after deleting and undoing every mapping that reads it.
func (c *Client) DeleteClaimGroup(id string) (*ClaimGroupDeleted, error) {
	var resp ClaimGroupDeleted
	if err := c.doDeleteResult(c.groupMappingURL("/claim-groups/"+url.PathEscape(id)), &resp); err != nil {
		return nil, fmt.Errorf("failed to delete the claim group: %w", err)
	}
	return &resp, nil
}

// ListGroupMappings returns the organization's mappings, oldest first.
func (c *Client) ListGroupMappings() ([]GroupMapping, error) {
	var resp struct {
		Mappings []GroupMapping `json:"mappings"`
	}
	if err := c.doGet(c.groupMappingURL("/mappings"), &resp); err != nil {
		return nil, fmt.Errorf("failed to list group mappings: %w", err)
	}
	return resp.Mappings, nil
}

// CreateRoleMapping maps a group to the member role (admin or member) and applies it.
func (c *Client) CreateRoleMapping(source GroupMappingSource, role string) (*GroupMappingCreated, error) {
	body := struct {
		GroupMappingSource
		Role string `json:"role"`
	}{source, role}
	var resp GroupMappingCreated
	if err := c.doPost(c.groupMappingURL("/mappings"), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to map the group to the role: %w", err)
	}
	return &resp, nil
}

// DeleteGroupMapping deletes a mapping and undoes what it gave.
func (c *Client) DeleteGroupMapping(id string) (*GroupMappingDeleted, error) {
	var resp GroupMappingDeleted
	if err := c.doDeleteResult(c.groupMappingURL("/mappings/"+url.PathEscape(id)), &resp); err != nil {
		return nil, fmt.Errorf("failed to delete the group mapping: %w", err)
	}
	return &resp, nil
}

// PreviewTeamLink returns what linking team teamID to the group would change. It changes nothing.
func (c *Client) PreviewTeamLink(teamID string, source GroupMappingSource) (*TeamLinkPreview, error) {
	body := struct {
		GroupMappingSource
		TeamID string `json:"team_id"`
	}{source, teamID}
	var resp struct {
		Preview *TeamLinkPreview `json:"preview"`
	}
	if err := c.doPost(c.groupMappingURL("/team-links/preview"), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to preview the team link: %w", err)
	}
	return resp.Preview, nil
}

// LinkTeamToGroup links team teamID to the group. confirmRemovals are the user ids the preview said
// would be taken off the team; the link is refused (409, code preview_stale) when they no longer are.
func (c *Client) LinkTeamToGroup(teamID string, source GroupMappingSource, confirmRemovals []string) (*TeamLinkResult, error) {
	if confirmRemovals == nil {
		confirmRemovals = []string{}
	}
	body := struct {
		GroupMappingSource
		TeamID          string   `json:"team_id"`
		ConfirmRemovals []string `json:"confirm_removals"`
	}{source, teamID, confirmRemovals}
	var resp TeamLinkResult
	if err := c.doPost(c.groupMappingURL("/team-links"), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to link the team: %w", err)
	}
	return &resp, nil
}

// ListGroupMappingScimGroups returns the SCIM groups the identity provider pushed for the organization.
func (c *Client) ListGroupMappingScimGroups() ([]GroupMappingScimGroup, error) {
	var resp struct {
		ScimGroups []GroupMappingScimGroup `json:"scim_groups"`
	}
	if err := c.doGet(c.groupMappingURL("/scim-groups"), &resp); err != nil {
		return nil, fmt.Errorf("failed to list SCIM groups: %w", err)
	}
	return resp.ScimGroups, nil
}

// ReconcileGroupMappings re-applies the organization's mappings to every active member now.
func (c *Client) ReconcileGroupMappings() (*GroupMappingReconcile, error) {
	var resp struct {
		Reconciled *GroupMappingReconcile `json:"reconciled"`
	}
	if err := c.doPost(c.groupMappingURL("/reconcile"), struct{}{}, &resp); err != nil {
		return nil, fmt.Errorf("failed to re-apply the group mappings: %w", err)
	}
	return resp.Reconciled, nil
}
