// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"fmt"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/designfile"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The reads a DESIGN_FILE job makes, answered from its snapshot (#6877, maintainer ruling option (c)).
//
// packages/core/designfile reads a project through ExportReader and PlanReader, which the CLI answers
// with its /api/cli/* routes. The runner holds no credential for those routes and is given none: the
// console froze the same reads into the job's config_snapshot at enqueue
// (apps/console/lib/jobs/design-file-snapshot.ts), each one the route's own read core passed through
// its wire contract, so every field below decodes the shape the CLI's client decodes. This file only
// LOOKS UP — it computes nothing a route would have computed, so the job and the CLI cannot disagree
// about what the project holds.

// designFileInputs is the frozen reads, as the console wrote them.
type designFileInputs struct {
	// ProjectID is the project every read below is about.
	ProjectID          string                         `json:"project_id"`
	Configurations     []types.ConfigurationSummary   `json:"configurations"`
	ProjectSettings    api.ProjectSettings            `json:"project_settings"`
	CloudIdentities    []api.CloudIdentity            `json:"cloud_identities"`
	ComponentSchema    *api.ComponentSchemaDocument   `json:"component_schema"`
	AddonCatalog       *api.AddonCatalogDocument      `json:"addon_catalog"`
	ProviderConfigKeys map[string]map[string][]string `json:"provider_config_keys"`
	Environments       []api.Environment              `json:"environments"`
	// EnvironmentReads are the per-environment reads, keyed by environment id — the address every
	// per-environment read in designfile uses (#5583).
	EnvironmentReads map[string]designFileEnvironmentReads `json:"environment_reads"`
}

// designFileEnvironmentReads is one environment's reads.
type designFileEnvironmentReads struct {
	Components []api.Component      `json:"components"`
	Addons     api.ProjectAddons    `json:"addons"`
	ByoCharts  api.ProjectByoCharts `json:"byo_charts"`
	IacSource  *api.IacSource       `json:"iac_source"`
}

// snapshotReader answers designfile's ExportReader and PlanReader from a job's frozen inputs.
type snapshotReader struct {
	in *designFileInputs
}

// Both interfaces, checked by the compiler rather than discovered at the first call.
var (
	_ designfile.ExportReader = snapshotReader{}
	_ designfile.PlanReader   = snapshotReader{}
)

// isProject reports whether `ref` — an id or a name, as designfile passes either — is the snapshot's
// project. A name compares case-insensitively, as the server's uniqueness index does.
func (r snapshotReader) isProject(ref string) bool {
	return ref == r.in.ProjectID || strings.EqualFold(ref, r.in.ProjectSettings.ProjectName)
}

// notThisProject is the error for a read about a project the snapshot does not hold. The job reads
// one project; anything else is a bug in the caller, not a missing project.
func (r snapshotReader) notThisProject(ref string) error {
	return fmt.Errorf("this design file job holds project %s, not %q", r.in.ProjectSettings.ProjectName, ref)
}

// environment returns one environment's reads, by id.
func (r snapshotReader) environment(env string) (designFileEnvironmentReads, error) {
	reads, ok := r.in.EnvironmentReads[env]
	if !ok {
		return designFileEnvironmentReads{}, fmt.Errorf("environment %q is not in this design file job's snapshot", env)
	}
	return reads, nil
}

// GetConfigurations returns the project's configuration summary — the only project the job reads.
func (r snapshotReader) GetConfigurations() ([]types.ConfigurationSummary, error) {
	return append([]types.ConfigurationSummary(nil), r.in.Configurations...), nil
}

// GetProjectSettings returns the project's region, IaC version and cloud account.
func (r snapshotReader) GetProjectSettings(project string) (*api.ProjectSettings, error) {
	if !r.isProject(project) {
		return nil, r.notThisProject(project)
	}
	settings := r.in.ProjectSettings
	return &settings, nil
}

// GetCloudIdentities returns the cloud accounts the enqueuer could see.
func (r snapshotReader) GetCloudIdentities() ([]api.CloudIdentity, error) {
	return append([]api.CloudIdentity(nil), r.in.CloudIdentities...), nil
}

// GetComponentSchema returns the published component registry as it was at enqueue.
func (r snapshotReader) GetComponentSchema() (*api.ComponentSchemaDocument, error) {
	if r.in.ComponentSchema == nil || len(r.in.ComponentSchema.Kinds) == 0 {
		return nil, fmt.Errorf("the design file job's snapshot carries no component schema")
	}
	return r.in.ComponentSchema, nil
}

// GetAddonCatalog returns the add-on catalog as it was at enqueue.
func (r snapshotReader) GetAddonCatalog() (*api.AddonCatalogDocument, error) {
	if r.in.AddonCatalog == nil || len(r.in.AddonCatalog.Addons) == 0 {
		return nil, fmt.Errorf("the design file job's snapshot carries no add-on catalog")
	}
	return r.in.AddonCatalog, nil
}

// ListEnvironments returns the project's environments, in the order the route listed them.
func (r snapshotReader) ListEnvironments(project string) ([]api.Environment, error) {
	if !r.isProject(project) {
		return nil, r.notThisProject(project)
	}
	return append([]api.Environment(nil), r.in.Environments...), nil
}

// ListComponents returns one environment's components, or — with env empty — every environment's,
// as the route does without `?env=`; narrowed to `kind` when one is given.
func (r snapshotReader) ListComponents(project, kind, env string) ([]api.Component, error) {
	if !r.isProject(project) {
		return nil, r.notThisProject(project)
	}
	var all []api.Component
	if env == "" {
		for _, e := range r.in.Environments {
			all = append(all, r.in.EnvironmentReads[e.ID].Components...)
		}
	} else {
		reads, err := r.environment(env)
		if err != nil {
			return nil, err
		}
		all = reads.Components
	}
	out := make([]api.Component, 0, len(all))
	for _, c := range all {
		if kind == "" || c.Kind == kind {
			out = append(out, c)
		}
	}
	return out, nil
}

// GetProjectAddons returns one environment's catalog add-ons.
func (r snapshotReader) GetProjectAddons(project, env string) (*api.ProjectAddons, error) {
	if !r.isProject(project) {
		return nil, r.notThisProject(project)
	}
	reads, err := r.environment(env)
	if err != nil {
		return nil, err
	}
	addons := reads.Addons
	return &addons, nil
}

// GetProjectByoCharts returns one environment's BYO charts.
func (r snapshotReader) GetProjectByoCharts(project, env string) (*api.ProjectByoCharts, error) {
	if !r.isProject(project) {
		return nil, r.notThisProject(project)
	}
	reads, err := r.environment(env)
	if err != nil {
		return nil, err
	}
	charts := reads.ByoCharts
	return &charts, nil
}

// GetProjectIacSource returns one environment's BYO IaC source, nil when it has none.
func (r snapshotReader) GetProjectIacSource(project, env string) (*api.IacSource, error) {
	if !r.isProject(project) {
		return nil, r.notThisProject(project)
	}
	reads, err := r.environment(env)
	if err != nil {
		return nil, err
	}
	return reads.IacSource, nil
}

// ResolveCloudAccount finds the cloud account `cloud.account` names: an id exactly, else a label that
// exactly one account carries. The rule `alethia plan` applies (apps/cli/cmd/project.go,
// matchCloudIdentity), so a file names the same account here as on a laptop.
func (r snapshotReader) ResolveCloudAccount(ref string) (api.CloudIdentity, error) {
	var matches []api.CloudIdentity
	for _, id := range r.in.CloudIdentities {
		if id.ID == ref {
			return id, nil
		}
		if id.Label == ref {
			matches = append(matches, id)
		}
	}
	switch len(matches) {
	case 1:
		return matches[0], nil
	case 0:
		labels := make([]string, 0, len(r.in.CloudIdentities))
		for _, id := range r.in.CloudIdentities {
			labels = append(labels, id.Label)
		}
		sort.Strings(labels)
		return api.CloudIdentity{}, fmt.Errorf("cloud account %q not found (have: %s)", ref, strings.Join(labels, ", "))
	default:
		ids := make([]string, len(matches))
		for i, m := range matches {
			ids[i] = m.ID
		}
		sort.Strings(ids)
		return api.CloudIdentity{}, fmt.Errorf("cloud account label %q is ambiguous — %d accounts share it (%s); name the id instead",
			ref, len(matches), strings.Join(ids, ", "))
	}
}

// knobAllowed is designfile.ExportOptions.KnobAllowed over the frozen allow-list: the same list the
// CLI embeds as provider_config_keys.json, generated from the one console definition.
func (r snapshotReader) knobAllowed(cloud, kind, key string) bool {
	for _, k := range r.in.ProviderConfigKeys[cloud][kind] {
		if k == key {
			return true
		}
	}
	return false
}
