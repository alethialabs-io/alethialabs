// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// apiClient is the subset of *api.Client used by the command logic. Commands
// depend on this interface (not the concrete client) so their run* functions can
// be unit-tested against an in-memory fake without a live control plane.
type apiClient interface {
	Whoami() (*api.WhoAmI, error)
	ListOrgs() ([]api.OrgSummary, error)
	ListMembers(orgID string) ([]api.Member, error)
	InviteMember(orgID, email, role string) (*api.Invitation, error)
	RemoveMember(orgID, memberID string) error
	ListTeams(orgID string) ([]api.Team, error)
	CreateTeam(orgID, name string) (*api.Team, error)
	DeleteTeam(orgID, teamID string) (string, error)
	ListTeamMembers(orgID, teamID string) ([]api.TeamMember, error)
	AddTeamMember(orgID, teamID, userID string) (*api.TeamMember, bool, error)
	RemoveTeamMember(orgID, teamID, userID string) error
	GetRunners() ([]api.Runner, error)
	RegisterRunner(name, cloudIdentityID string) (*api.RunnerRegistration, error)
	ApplyDesign(p api.ApplyDesignParams) (*api.DesignApplyResult, error)
	GetClusters() ([]api.ClusterSummary, error)
	GetConfigurations() ([]types.ConfigurationSummary, error)
	ExportConfiguration(projectName, format, env string) (*api.ConfigurationExport, error)
	GetRepositories(provider string) ([]api.Repository, error)
	ListServiceTokens() ([]api.ServiceToken, error)
	CreateServiceToken(name string, expiresInDays int) (*api.CreatedServiceToken, error)
	RevokeServiceToken(id string) error
	GetProviderStatus(provider string) (*api.ProviderStatus, error)
	VerifyProviderIdentity(provider, identityID string) (*api.ConnectIdentityResponse, error)
	GetJobs(status string, limit, offset int) (*api.JobsPage, error)
	GetJob(jobID string) (*api.ProvisionJob, error)
	GetSigningKeys() ([]api.SigningKey, error)
	ListChannels() ([]api.Channel, error)
	CreateChannel(name, channelType string, config map[string]interface{}) (*api.CreatedChannel, error)
	DeleteChannel(channelID string) error
	VerifyChannel(channelID string) (*api.Channel, error)
	ListAlertRules() ([]api.AlertRule, error)
	CreateAlertRule(name string, eventPatterns, channelIDs []string, severity string, throttleSeconds int) (*api.AlertRule, error)
	DeleteAlertRule(ruleID string) error
	ListActivity(limit int) ([]api.ActivityEntry, error)
	ListRoles() ([]api.Role, error)
	CreateRole(name string, permissionKeys []string) (*api.Role, error)
	UpdateRole(roleID, name, description string, permissionKeys []string) (*api.Role, string, error)
	DeleteRole(roleID string) (string, error)
	ListClassificationDimensions() ([]api.ClassificationDimension, error)
	GetResourceClassifications(kind, id string) ([]api.ClassificationAssignment, error)
	AssignClassification(kind, id, dimensionKey, valueSlug string) ([]api.ClassificationAssignment, error)
	UnassignClassification(kind, id, valueSlug string) error
	ListGrants() ([]api.Grant, error)
	AddGrant(params api.AddGrantParams) (*api.Grant, string, error)
	RemoveGrant(grantID string) (string, error)
	ListSsoProviders() ([]api.SsoProvider, error)
	GetSsoProvider(id string) (*api.SsoProvider, error)
	CreateSsoProvider(spec api.SsoProviderSpec) (*api.SsoProvider, *api.SsoDomainVerification, error)
	UpdateSsoProvider(id string, change api.SsoProviderChange) (*api.SsoProvider, error)
	DeleteSsoProvider(id string) error
	GetBilling() (*api.Billing, error)
	GetUsage() (*api.Usage, error)
	ListFleetPools() ([]api.FleetPool, error)
	SetFleetPool(provider string, update api.FleetPoolUpdate) (*api.FleetPool, error)
	CreateProject(params api.CreateProjectParams) (*api.Project, error)
	ListEnvironments(project string) ([]api.Environment, error)
	AddEnvironment(params api.AddEnvironmentParams) (*api.Environment, error)
	ListComponents(project, kind, env string) ([]api.Component, error)
	AddComponent(project, kind, name, env string, fields map[string]interface{}) (*api.Component, error)
	RemoveComponent(project, kind, name, env string) error
	GetProjectDrift(project, env string) (*api.DriftPosture, error)
	GetEnvironmentCost(project, env string) (*api.EnvironmentCost, error)
	GetProjectProtection(project string) ([]api.ProtectionRule, error)
	UpdateProjectSwitches(project string, rescanOnPush bool) (*api.ProjectSwitches, error)
	UpdatePrPlanEnvironments(project string, names []string) (*api.ProjectSwitches, error)
	UpdateProjectManagement(project string, change api.ManagementChange) (*api.ProjectManagement, error)
	RetryProjectSync(project string) (*api.SyncRetry, error)
	GetProjectProbes(project string) ([]api.ProbeState, error)
	GetProjectAddons(project, env string) (*api.ProjectAddons, error)
	AttachChart(p api.AttachChartParams) (*api.ByoAttachResult, error)
	DetachChart(project, env, id string) error
	ScanChart(project, env, id string) (*api.ByoScanResult, error)
	AttachIac(p api.AttachIacParams) (*api.ByoAttachResult, error)
	DetachIac(project, env string) error
	ScanIac(project, env string) (*api.ByoScanResult, error)
	EnableAddon(p api.EnableAddonParams) error
	DisableAddon(project, env, addonID string) error
	GetProjectByoCharts(project, env string) (*api.ProjectByoCharts, error)
	GetProjectIacSource(project, env string) (*api.IacSource, error)
	GetProjectPromotions(project, env string) ([]api.Promotion, error)
	GetPromotion(project, promotionID string) (*api.PromotionDetail, error)
	GetProjectStagedChanges(project, env string) (*api.StagedChanges, error)
	GetCloudInventory(cloudIdentityID string) (*api.CloudInventory, error)
	GetOrgSettings() (*api.OrgSettings, error)
	ListAgents() ([]api.Agent, error)
	GetAgent(id string) (*api.Agent, error)
	GetGitHubAppStatus() (*api.GitHubAppStatus, error)

	// The identity-governance families (EDN-P0, #8649). Each is declared in its family's own
	// <family>_client.go, so the unit that builds a family adds its methods there, not here.
	ssoPolicyClient
	groupMappingClient
	scimClient
	auditStreamClient
	signInPolicyClient
	// The instance license (#8937), declared in license_client.go the same way.
	licenseClient
}

// Ensure the concrete client satisfies the interface at compile time.
var _ apiClient = (*api.Client)(nil)
