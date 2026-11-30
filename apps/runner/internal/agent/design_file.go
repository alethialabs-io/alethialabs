// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/designfile"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The DESIGN_FILE job (#6877, GIT-G4): render a project as `alethia.yaml`, or plan a candidate
// `alethia.yaml` against the project, with the one implementation the CLI runs
// (packages/core/designfile). It reads only what its snapshot carries (design_file_reader.go): it
// runs against no cloud, talks to no console read route, and writes nothing but its own result.
//
// Modes:
//   - render — BuildExport + Render. The file it writes plans as "nothing to change" against the
//     project it was rendered from (the round trip TestDesignFile_RenderedFilePlansAsNoChange pins).
//   - plan   — Parse + Normalize + Validate + ComputePlan of the candidate file, as `alethia plan`.
//   - sync   — the one writer (GIT-G6). Not here: a job whose inputs are a frozen snapshot of reads has
//     nothing it could write through, so it is refused by name rather than half-done.

// designFileSnapshotVersion is the snapshot format this runner reads. Mirrors the console's
// DESIGN_FILE_SNAPSHOT_VERSION (apps/console/lib/jobs/design-file-snapshot.ts).
const designFileSnapshotVersion = 1

// designFileSnapshotKey is the config_snapshot key the job's snapshot lives under.
const designFileSnapshotKey = "design_file"

// designFileResultKey is the execution_metadata key the job's result is posted under.
const designFileResultKey = "design_file_result"

// The modes the job runs.
const (
	designFileModeRender = "render"
	designFileModePlan   = "plan"
)

// designFileSnapshot is the `design_file` value of the job's config_snapshot. Decoded strictly: a key
// this runner has no field for is a snapshot it does not understand, and it says so.
type designFileSnapshot struct {
	Version       int    `json:"version"`
	Mode          string `json:"mode"`
	ProjectID     string `json:"project_id"`
	EnvironmentID string `json:"environment_id,omitempty"`
	All           bool   `json:"all,omitempty"`
	// Payload is the designFilePayload inline. Exactly one of Payload and Bundle is set.
	Payload json.RawMessage `json:"payload,omitempty"`
	// Bundle names the payload in the console's object store; the bytes arrive with the claim.
	Bundle *designFileBundleRef `json:"bundle,omitempty"`
}

// designFileBundleRef is where the payload is, and what its bytes hash to.
type designFileBundleRef struct {
	Ref    string `json:"ref"`
	Sha256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// designFilePayload is the frozen reads and, for a plan, the file to plan.
type designFilePayload struct {
	Inputs    designFileInputs     `json:"inputs"`
	Candidate *designFileCandidate `json:"candidate,omitempty"`
}

// designFileCandidate is the file a plan job plans, and the values files it names.
type designFileCandidate struct {
	Content     string            `json:"content"`
	ValuesFiles map[string]string `json:"values_files,omitempty"`
}

// designFileJob is a decoded, verified job: what to do, and what to do it over.
type designFileJob struct {
	snapshot designFileSnapshot
	payload  designFilePayload
}

// decodeDesignFileJob reads the job's snapshot and its payload — inline, or the claim's bundle after
// its sha256 matches the one the (signed) snapshot names. Every refusal names what was wrong.
func decodeDesignFileJob(configSnapshot map[string]any, bundle []byte) (*designFileJob, error) {
	raw, ok := configSnapshot[designFileSnapshotKey]
	if !ok {
		return nil, fmt.Errorf("the job's snapshot has no %q section", designFileSnapshotKey)
	}
	data, err := json.Marshal(raw)
	if err != nil {
		return nil, fmt.Errorf("read the job's snapshot: %w", err)
	}
	var snap designFileSnapshot
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&snap); err != nil {
		return nil, fmt.Errorf("the job's %s snapshot is not one this runner reads: %w", designFileSnapshotKey, err)
	}
	if snap.Version != designFileSnapshotVersion {
		return nil, fmt.Errorf("the job's %s snapshot is version %d; this runner reads version %d",
			designFileSnapshotKey, snap.Version, designFileSnapshotVersion)
	}
	switch snap.Mode {
	case designFileModeRender, designFileModePlan:
	case "sync":
		return nil, fmt.Errorf("design file mode sync writes to the project, and this job reads a frozen snapshot; sync is not run here")
	default:
		return nil, fmt.Errorf("unknown design file mode %q (want %s or %s)", snap.Mode, designFileModeRender, designFileModePlan)
	}

	var payload []byte
	switch {
	case len(snap.Payload) > 0 && snap.Bundle != nil:
		return nil, fmt.Errorf("the job's snapshot carries its payload both inline and as a bundle")
	case len(snap.Payload) > 0:
		payload = snap.Payload
	case snap.Bundle != nil:
		if len(bundle) == 0 {
			return nil, fmt.Errorf("the job's snapshot names bundle %s, and the claim did not hand it over", snap.Bundle.Ref)
		}
		sum := sha256.Sum256(bundle)
		if got := hex.EncodeToString(sum[:]); !strings.EqualFold(got, snap.Bundle.Sha256) {
			return nil, fmt.Errorf("the design file bundle does not match its snapshot: sha256 %s, want %s", got, snap.Bundle.Sha256)
		}
		payload = bundle
	default:
		return nil, fmt.Errorf("the job's snapshot carries no payload")
	}

	job := &designFileJob{snapshot: snap}
	if err := json.Unmarshal(payload, &job.payload); err != nil {
		return nil, fmt.Errorf("read the design file payload: %w", err)
	}
	if job.payload.Inputs.ProjectID != snap.ProjectID {
		return nil, fmt.Errorf("the design file payload is about project %s, the snapshot about %s",
			job.payload.Inputs.ProjectID, snap.ProjectID)
	}
	if snap.Mode == designFileModePlan && job.payload.Candidate == nil {
		return nil, fmt.Errorf("a plan design file job carries no candidate file")
	}
	return job, nil
}

// executeDesignFile runs a DESIGN_FILE job and posts its result to execution_metadata. bundle is the
// claim's `design_file_bundle` (nil when the payload is inline).
func (w *Runner) executeDesignFile(ctx context.Context, job *Job, bundle []byte, stdout, stderr *JobLogger) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	dj, err := decodeDesignFileJob(job.ConfigSnapshot, bundle)
	if err != nil {
		return err
	}
	var result map[string]any
	switch dj.snapshot.Mode {
	case designFileModeRender:
		fmt.Fprintf(stdout, "Rendering %s for project %s...\n", designfile.FileName, dj.payload.Inputs.ProjectSettings.ProjectName)
		result, err = renderDesignFile(dj)
	default:
		fmt.Fprintf(stdout, "Planning %s against project %s...\n", designfile.FileName, dj.payload.Inputs.ProjectSettings.ProjectName)
		result, err = planDesignFile(dj)
	}
	if err != nil {
		return err
	}
	if refusal, ok := result["refusal"].(string); ok && refusal != "" {
		fmt.Fprintln(stderr, refusal)
	}
	// The result IS the job's deliverable: if it cannot be persisted the job must not report success.
	if err := w.api.UpdateJobStatus(job.ID, "PROCESSING", "", map[string]any{designFileResultKey: result}); err != nil {
		return fmt.Errorf("persist the design file result: %w", err)
	}
	return nil
}

// renderDesignFile writes the project as `alethia.yaml`: one environment, every environment, or —
// when the snapshot names neither and the project has several — the default one.
func renderDesignFile(dj *designFileJob) (map[string]any, error) {
	in := &dj.payload.Inputs
	r := snapshotReader{in: in}
	pickDefault := func(string, []string) (string, error) {
		for _, e := range in.Environments {
			if e.IsDefault {
				return e.ID, nil
			}
		}
		return "", fmt.Errorf("project %s has several environments and none is the default; name one", in.ProjectSettings.ProjectName)
	}
	ex, err := designfile.BuildExport(r, designfile.ExportOptions{
		Project:     in.ProjectID,
		Env:         dj.snapshot.EnvironmentID,
		All:         dj.snapshot.All,
		KnobAllowed: r.knobAllowed,
	}, pickDefault)
	if err != nil {
		return nil, err
	}
	file, err := ex.Render()
	if err != nil {
		return nil, err
	}
	notes := ex.Notes
	if notes == nil {
		notes = []string{}
	}
	return map[string]any{
		"mode":    designFileModeRender,
		"project": in.ProjectSettings.ProjectName,
		"file":    string(file),
		"notes":   notes,
	}, nil
}

// planDesignFile plans the candidate file against the project, as `alethia plan` does
// (apps/cli/cmd/apply.go, planFromFile): parse, normalize, validate against the published schema and
// catalog, then compute. A file naming another project is refused: this job holds one project's reads,
// and against it every other project would plan as "create".
func planDesignFile(dj *designFileJob) (map[string]any, error) {
	in := &dj.payload.Inputs
	cand := dj.payload.Candidate
	m, err := designfile.Parse([]byte(cand.Content))
	if err != nil {
		return nil, err
	}
	m.Normalize()
	if !strings.EqualFold(m.Project, in.ProjectSettings.ProjectName) {
		return nil, fmt.Errorf("%s names project %q; this job plans project %s", designfile.FileName, m.Project, in.ProjectSettings.ProjectName)
	}
	r := snapshotReader{in: in}
	var schema *api.ComponentSchemaDocument
	if m.DeclaresComponents() {
		if schema, err = r.GetComponentSchema(); err != nil {
			return nil, err
		}
	}
	var catalog *api.AddonCatalogDocument
	if m.DeclaresAddons() {
		if err := loadCandidateValuesFiles(m, cand.ValuesFiles); err != nil {
			return nil, err
		}
		if catalog, err = r.GetAddonCatalog(); err != nil {
			return nil, err
		}
	}
	if err := m.Validate(designfile.Rules{
		Stages:     enumStrings(types.AllEnvironmentStages),
		Placements: enumStrings(types.AllPlacementModes),
		Schema:     schema,
		Addons:     catalog,
		AddonModes: enumStrings(types.AllAddonModes),
	}); err != nil {
		return nil, err
	}
	plan, err := designfile.ComputePlan(r, m, catalog)
	if err != nil {
		return nil, err
	}
	envs, comps, updates := plan.Counts()
	enable, addonUpdates := plan.AddonCounts()
	refusal := ""
	if err := plan.Refusal(); err != nil {
		refusal = err.Error()
	}
	return map[string]any{
		"mode":        designFileModePlan,
		"project":     in.ProjectSettings.ProjectName,
		"has_changes": plan.HasChanges(),
		"refusal":     refusal,
		"counts": map[string]int{
			"environments":  envs,
			"components":    comps,
			"updates":       updates,
			"addon_enables": enable,
			"addon_updates": addonUpdates,
		},
		"plan": planWithoutManifest(plan),
	}, nil
}

// planWithoutManifest is the plan's JSON without its `manifest` — the candidate file, which the
// enqueuer already holds, and a key the console's metadata scrub drops by name anyway.
func planWithoutManifest(plan *designfile.Plan) map[string]any {
	data, err := json.Marshal(plan)
	if err != nil {
		return map[string]any{}
	}
	out := map[string]any{}
	if err := json.Unmarshal(data, &out); err != nil {
		return map[string]any{}
	}
	delete(out, "manifest")
	return out
}

// loadCandidateValuesFiles writes the candidate's values files into a private temporary directory and
// lets the manifest read them from there, through its own confined reader (LoadValuesFiles). A path
// that is not local to that directory is refused before anything is written.
func loadCandidateValuesFiles(m *designfile.Manifest, files map[string]string) error {
	dir, err := os.MkdirTemp("", "design-file-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	for rel, content := range files {
		if !filepath.IsLocal(rel) {
			return fmt.Errorf("values file %q is not a path inside the repository", rel)
		}
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			return err
		}
	}
	return m.LoadValuesFiles(dir)
}

// enumStrings renders a generated enum's values as plain strings, in schema order.
func enumStrings[T ~string](values []T) []string {
	out := make([]string, len(values))
	for i, v := range values {
		out[i] = string(v)
	}
	return out
}
