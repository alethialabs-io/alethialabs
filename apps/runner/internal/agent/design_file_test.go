// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// designFileFixture is a project as the console freezes it: two environments, one database each, a
// database field the published schema marks secret, and a provider_config carrying one settable knob
// and one that is not.
func designFileFixture() designFileInputs {
	account := "ci1"
	provider := "aws"
	return designFileInputs{
		ProjectID:      "p1",
		Configurations: []types.ConfigurationSummary{{ID: "p1", ProjectName: "web", CloudProvider: "aws"}},
		ProjectSettings: api.ProjectSettings{
			ID: "p1", ProjectName: "web", Region: "eu-west-1", IacVersion: "1.9.0",
			CloudIdentityID: &account, CloudProvider: &provider,
		},
		CloudIdentities: []api.CloudIdentity{{ID: "ci1", Provider: "aws", Label: "AWS (123456789012)"}},
		ComponentSchema: &api.ComponentSchemaDocument{Version: "v1", Kinds: []api.ComponentSchemaKind{{
			Kind: "databases", Fields: []string{"engine", "engine_version", "admin_password", "provider_config"},
			Schema: map[string]any{"properties": map[string]any{
				"engine":          map[string]any{"type": "string"},
				"engine_version":  map[string]any{"type": "string"},
				"admin_password":  map[string]any{"type": "string", "writeOnly": true},
				"provider_config": map[string]any{"type": "object"},
			}},
		}}},
		AddonCatalog:       &api.AddonCatalogDocument{},
		ProviderConfigKeys: map[string]map[string][]string{"aws": {"databases": {"rds_instance_class"}}},
		Environments: []api.Environment{
			{ID: "e1", Name: "prod", Stage: "production", PlacementMode: "dedicated", IsDefault: true},
			{ID: "e2", Name: "staging", Stage: "staging", PlacementMode: "namespace"},
		},
		EnvironmentReads: map[string]designFileEnvironmentReads{
			"e1": {
				Components: []api.Component{{ID: "c1", Kind: "databases", Name: "orders", Status: "ACTIVE", Config: map[string]any{
					"engine": "postgres", "engine_version": "15", "admin_password": "hunter2",
					"provider_config": map[string]any{"rds_instance_class": "db.t4g.small", "not_a_knob": "x"},
				}}},
				Addons:    api.ProjectAddons{Environment: "prod"},
				ByoCharts: api.ProjectByoCharts{Environment: "prod"},
			},
			"e2": {
				Components: []api.Component{{ID: "c2", Kind: "databases", Name: "orders", Status: "ACTIVE", Config: map[string]any{"engine": "postgres"}}},
				Addons:     api.ProjectAddons{Environment: "staging"},
				ByoCharts:  api.ProjectByoCharts{Environment: "staging"},
			},
		},
	}
}

// asJSONMap round-trips v through JSON into the generic shape a decoded config_snapshot has.
func asJSONMap(t *testing.T, v any) map[string]any {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]any{}
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// inlineSnapshot is a config_snapshot carrying `payload` inline.
func inlineSnapshot(t *testing.T, head map[string]any, payload designFilePayload) map[string]any {
	t.Helper()
	section := map[string]any{"version": 1, "project_id": payload.Inputs.ProjectID}
	for k, v := range head {
		section[k] = v
	}
	section["payload"] = asJSONMap(t, payload)
	return map[string]any{designFileSnapshotKey: section}
}

// runDesignFile executes the job and returns the posted result.
func runDesignFile(t *testing.T, snapshot map[string]any, bundle []byte) (map[string]any, error) {
	t.Helper()
	mock := &mockAPI{}
	w := NewWithAPI(Config{Operator: "self"}, mock)
	log := NewJobLogger(&mockAPI{}, "df-1", "stdout")
	job := &Job{ID: "df-1", JobType: string(types.JobTypeDesignFile), ConfigSnapshot: snapshot}
	if err := w.executeDesignFile(context.Background(), job, bundle, log, log); err != nil {
		return nil, err
	}
	mock.mu.Lock()
	defer mock.mu.Unlock()
	for _, u := range mock.statusUpdates {
		if r, ok := u.metadata[designFileResultKey].(map[string]any); ok {
			return r, nil
		}
	}
	t.Fatal("the job posted no design_file_result")
	return nil, nil
}

// The acceptance test of GIT-G4: the file a render job writes, planned by a plan job against the same
// frozen project, is "nothing to change". Secret and non-allow-listed values stay out of the file.
func TestDesignFile_RenderedFilePlansAsNoChange(t *testing.T) {
	inputs := designFileFixture()
	rendered, err := runDesignFile(t, inlineSnapshot(t, map[string]any{"mode": "render", "all": true}, designFilePayload{Inputs: inputs}), nil)
	if err != nil {
		t.Fatal(err)
	}
	file, _ := rendered["file"].(string)
	if !strings.Contains(file, "project: web") || !strings.Contains(file, "rds_instance_class: db.t4g.small") {
		t.Fatalf("the rendered file does not describe the project:\n%s", file)
	}
	body := file[strings.Index(file, "\nproject:"):]
	if strings.Contains(file, "hunter2") || strings.Contains(body, "admin_password") || strings.Contains(body, "not_a_knob") {
		t.Fatalf("a secret or non-allow-listed value reached the file:\n%s", file)
	}

	planned, err := runDesignFile(t, inlineSnapshot(t, map[string]any{"mode": "plan"},
		designFilePayload{Inputs: inputs, Candidate: &designFileCandidate{Content: file}}), nil)
	if err != nil {
		t.Fatal(err)
	}
	if planned["has_changes"] != false || planned["refusal"] != "" {
		t.Fatalf("a rendered file plans as a change against its own project: %+v", planned)
	}
	plan, _ := planned["plan"].(map[string]any)
	if _, ok := plan["manifest"]; ok {
		t.Error("the posted plan carries the manifest")
	}
}

// A render with no environment named writes the default one, not a picker prompt.
func TestDesignFile_RenderDefaultsToTheDefaultEnvironment(t *testing.T) {
	rendered, err := runDesignFile(t, inlineSnapshot(t, map[string]any{"mode": "render"}, designFilePayload{Inputs: designFileFixture()}), nil)
	if err != nil {
		t.Fatal(err)
	}
	file, _ := rendered["file"].(string)
	if !strings.Contains(file, "- name: prod") || strings.Contains(file, "- name: staging") {
		t.Fatalf("want only the default environment:\n%s", file)
	}
}

// A plan of a changed file reports the change.
func TestDesignFile_PlanReportsAChange(t *testing.T) {
	candidate := "project: web\ncloud:\n  region: eu-west-1\nenvironments:\n  - name: prod\n    stage: production\n    placement: dedicated\n    components:\n      databases:\n        - name: orders\n          engine_version: \"16\"\n"
	planned, err := runDesignFile(t, inlineSnapshot(t, map[string]any{"mode": "plan"},
		designFilePayload{Inputs: designFileFixture(), Candidate: &designFileCandidate{Content: candidate}}), nil)
	if err != nil {
		t.Fatal(err)
	}
	if planned["has_changes"] != true {
		t.Fatalf("a changed engine_version plans as no change: %+v", planned)
	}
}

// A candidate naming another project is refused: against this project's reads it would plan as a
// project to create.
func TestDesignFile_PlanRefusesAnotherProject(t *testing.T) {
	_, err := runDesignFile(t, inlineSnapshot(t, map[string]any{"mode": "plan"},
		designFilePayload{Inputs: designFileFixture(), Candidate: &designFileCandidate{Content: "project: other\nenvironments:\n  - name: prod\n    stage: production\n"}}), nil)
	if err == nil || !strings.Contains(err.Error(), `names project "other"`) {
		t.Fatalf("want a refusal naming the other project, got %v", err)
	}
}

// bundleSnapshot is a config_snapshot referencing `payload` as a bundle, and the bundle's bytes.
func bundleSnapshot(t *testing.T, payload designFilePayload) (map[string]any, []byte) {
	t.Helper()
	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(data)
	return map[string]any{designFileSnapshotKey: map[string]any{
		"version": 1, "mode": "render", "project_id": payload.Inputs.ProjectID, "all": true,
		"bundle": map[string]any{"ref": "bundles/x.json", "sha256": hex.EncodeToString(sum[:]), "size": len(data)},
	}}, data
}

// A bundled payload is read only after its bytes hash to the sha256 the snapshot names.
func TestDesignFile_BundleIsCheckedAgainstItsHash(t *testing.T) {
	snapshot, data := bundleSnapshot(t, designFilePayload{Inputs: designFileFixture()})
	if _, err := runDesignFile(t, snapshot, data); err != nil {
		t.Fatalf("a matching bundle was refused: %v", err)
	}

	tampered := append([]byte(nil), data...)
	tampered[len(tampered)-2] = ' '
	if _, err := runDesignFile(t, snapshot, tampered); err == nil || !strings.Contains(err.Error(), "does not match its snapshot") {
		t.Fatalf("want a hash refusal for a changed bundle, got %v", err)
	}
	if _, err := runDesignFile(t, snapshot, nil); err == nil || !strings.Contains(err.Error(), "did not hand it over") {
		t.Fatalf("want a refusal for a missing bundle, got %v", err)
	}
}

// Every malformed snapshot is refused by name, before anything runs.
func TestDesignFile_SnapshotRefusals(t *testing.T) {
	payload := designFilePayload{Inputs: designFileFixture()}
	for name, tc := range map[string]struct {
		snapshot map[string]any
		want     string
	}{
		"no section":   {map[string]any{}, `has no "design_file" section`},
		"sync":         {inlineSnapshot(t, map[string]any{"mode": "sync"}, payload), "sync is not run here"},
		"unknown mode": {inlineSnapshot(t, map[string]any{"mode": "apply"}, payload), "unknown design file mode"},
		"version":      {inlineSnapshot(t, map[string]any{"mode": "render", "version": 2}, payload), "version 2"},
		"unknown key":  {inlineSnapshot(t, map[string]any{"mode": "render", "extra": true}, payload), "not one this runner reads"},
		"plan without candidate": {
			inlineSnapshot(t, map[string]any{"mode": "plan"}, payload), "carries no candidate",
		},
		"other project": {
			inlineSnapshot(t, map[string]any{"mode": "render", "project_id": "p2"}, payload), "about project p1, the snapshot about p2",
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := runDesignFile(t, tc.snapshot, nil)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want an error containing %q, got %v", tc.want, err)
			}
		})
	}
}

// A values file whose path leaves the candidate's directory is refused before anything is written.
func TestDesignFile_ValuesFileMustBeLocal(t *testing.T) {
	err := loadCandidateValuesFiles(nil, map[string]string{"../escape.yaml": "a: 1"})
	if err == nil || !strings.Contains(err.Error(), "not a path inside the repository") {
		t.Fatalf("want a refusal for an escaping values file, got %v", err)
	}
}

// The cloud account a file names resolves by id, or by a label exactly one account carries.
func TestDesignFile_ResolveCloudAccount(t *testing.T) {
	in := designFileFixture()
	in.CloudIdentities = append(in.CloudIdentities,
		api.CloudIdentity{ID: "ci2", Provider: "gcp", Label: "shared"},
		api.CloudIdentity{ID: "ci3", Provider: "gcp", Label: "shared"})
	r := snapshotReader{in: &in}
	if id, err := r.ResolveCloudAccount("ci2"); err != nil || id.ID != "ci2" {
		t.Errorf("by id: %+v %v", id, err)
	}
	if id, err := r.ResolveCloudAccount("AWS (123456789012)"); err != nil || id.ID != "ci1" {
		t.Errorf("by label: %+v %v", id, err)
	}
	if _, err := r.ResolveCloudAccount("shared"); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Errorf("want an ambiguity refusal, got %v", err)
	}
	if _, err := r.ResolveCloudAccount("nope"); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Errorf("want a not-found refusal, got %v", err)
	}
}

// A read about an environment or a project the snapshot does not hold is an error, never an empty
// answer: "not frozen" must not read as "has nothing".
func TestDesignFile_ReaderRefusesWhatItDoesNotHold(t *testing.T) {
	in := designFileFixture()
	r := snapshotReader{in: &in}
	if _, err := r.GetProjectAddons("p1", "e9"); err == nil {
		t.Error("an environment outside the snapshot read as empty")
	}
	if _, err := r.ListEnvironments("p2"); err == nil {
		t.Error("another project read as this one")
	}
	all, err := r.ListComponents("web", "databases", "")
	if err != nil || len(all) != 2 {
		t.Errorf("every environment's components, by project name: %d %v", len(all), err)
	}
}

// A result that cannot be persisted fails the job.
func TestDesignFile_PersistFailureFailsTheJob(t *testing.T) {
	api := &persistErrAPI{mockAPI: &mockAPI{}, err: errors.New("console unreachable")}
	w := NewWithAPI(Config{Operator: "self"}, api)
	log := NewJobLogger(&mockAPI{}, "df-1", "stdout")
	job := &Job{ID: "df-1", JobType: string(types.JobTypeDesignFile),
		ConfigSnapshot: inlineSnapshot(t, map[string]any{"mode": "render", "all": true}, designFilePayload{Inputs: designFileFixture()})}
	if err := w.executeDesignFile(context.Background(), job, nil, log, log); err == nil {
		t.Fatal("a result that could not be posted read as success")
	}
}
