// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package types

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// updateDesignContract rewrites the shared fixture from the Go half. The console's
// tests/validations/design-contract.test.ts reads the same file and builds it from the TS half, so
// a regenerated fixture that the TS side does not also produce fails there.
var updateDesignContract = flag.Bool("update-design-contract", false, "rewrite apps/console/tests/fixtures/design-contract/contract.json")

// designContractFixture lives in the console's tree, not in testdata/: the console test that reads it
// is cached by turbo on apps/console's own files, so a fixture there needs no cross-tree cache input.
const designContractFixture = "../../../apps/console/tests/fixtures/design-contract/contract.json"

// contractShape is a field's JSON shape: its wire type, and for an object its properties, for an
// array its items. The TS side derives the same from the zod schema's JSON Schema.
type contractShape struct {
	Type       string                   `json:"type"`
	Properties map[string]contractShape `json:"properties,omitempty"`
	Items      *contractShape           `json:"items,omitempty"`
}

// shapeOf reads a Go type's JSON shape from its kind and json tags.
func shapeOf(t *testing.T, rt reflect.Type) contractShape {
	t.Helper()
	for rt.Kind() == reflect.Pointer {
		rt = rt.Elem()
	}
	// An if-chain rather than a switch on reflect.Kind: the shapes the contract states are a small
	// subset, and the exhaustive linter would demand every Kind.
	k := rt.Kind()
	if k == reflect.String {
		return contractShape{Type: "string"}
	}
	if k == reflect.Bool {
		return contractShape{Type: "boolean"}
	}
	if k == reflect.Int || k == reflect.Int32 || k == reflect.Int64 {
		return contractShape{Type: "integer"}
	}
	if k == reflect.Slice {
		items := shapeOf(t, rt.Elem())
		return contractShape{Type: "array", Items: &items}
	}
	if k == reflect.Struct {
		props := map[string]contractShape{}
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			name := jsonName(f)
			if name == "" {
				continue
			}
			props[name] = shapeOf(t, f.Type)
		}
		return contractShape{Type: "object", Properties: props}
	}
	t.Fatalf("design contract: %s has no JSON shape the contract can state", rt)
	return contractShape{}
}

// jsonName is a struct field's JSON key, or "" when it is not serialised.
func jsonName(f reflect.StructField) string {
	tag := f.Tag.Get("json")
	if tag == "" || tag == "-" {
		return ""
	}
	return strings.Split(tag, ",")[0]
}

// taggedContractFields lists the `contract:"design"` fields of a kind's struct, by JSON key.
func taggedContractFields(rt reflect.Type) map[string]reflect.StructField {
	out := map[string]reflect.StructField{}
	for i := 0; i < rt.NumField(); i++ {
		f := rt.Field(i)
		if f.Tag.Get("contract") == "design" {
			out[jsonName(f)] = f
		}
	}
	return out
}

// buildDesignContract renders the fixture from the Go half.
func buildDesignContract(t *testing.T) map[string]any {
	t.Helper()
	kinds := map[string]reflect.Type{
		"service": reflect.TypeOf(ProjectServiceConfig{}),
		"cluster": reflect.TypeOf(ProjectClusterConfig{}),
	}

	// Every tagged struct field is in the table, and every table entry is a tagged struct field.
	for kind, rt := range kinds {
		tagged := taggedContractFields(rt)
		inTable := map[string]bool{}
		for _, f := range DesignContractFields {
			if f.Kind == kind {
				inTable[f.Key] = true
			}
		}
		for key := range tagged {
			if !inTable[key] {
				t.Errorf("design contract: %s.%s is tagged contract:\"design\" but is not in DesignContractFields", kind, key)
			}
		}
		for key := range inTable {
			if _, ok := tagged[key]; !ok {
				t.Errorf("design contract: DesignContractFields lists %s.%s, but no %s field is tagged contract:\"design\" with that json key", kind, key, rt.Name())
			}
		}
	}

	clouds := make([]string, 0, len(DesignContractClouds))
	for _, c := range DesignContractClouds {
		clouds = append(clouds, string(c))
	}

	fields := make([]any, 0, len(DesignContractFields))
	for _, f := range DesignContractFields {
		rt, ok := kinds[f.Kind]
		if !ok {
			t.Fatalf("design contract: unknown kind %q", f.Kind)
		}
		sf, ok := taggedContractFields(rt)[f.Key]
		if !ok {
			continue // reported above
		}
		for cloud := range f.Unavailable {
			if !containsCloud(cloud) {
				t.Errorf("design contract: %s.%s names %q, which is not a contract cloud", f.Kind, f.Key, cloud)
			}
		}
		fields = append(fields, map[string]any{
			"kind":        f.Kind,
			"key":         f.Key,
			"label":       f.Label,
			"shape":       shapeOf(t, sf.Type),
			"default":     f.Default,
			"offered":     f.Offered,
			"owner":       f.Owner,
			"unavailable": f.Unavailable,
		})
	}

	targets := make([]any, 0, len(DesignContractBindingTargets))
	for _, b := range DesignContractBindingTargets {
		facets := make([]string, 0, len(b.Facets))
		for _, f := range b.Facets {
			facets = append(facets, string(f))
		}
		sort.Strings(facets)
		targets = append(targets, map[string]any{
			"kind":        string(b.Kind),
			"facets":      facets,
			"offered":     b.Offered,
			"owner":       b.Owner,
			"unavailable": b.Unavailable,
		})
	}

	cpDefaults := map[string]any{}
	for _, c := range DesignContractClouds {
		perStage := map[string]any{}
		for _, s := range AllEnvironmentStages {
			if n := DefaultControlPlaneNodes(c, s); n > 0 {
				perStage[string(s)] = n
			}
		}
		if len(perStage) > 0 {
			cpDefaults[string(c)] = perStage
		}
	}

	return map[string]any{
		"clouds":          clouds,
		"fields":          fields,
		"binding_targets": targets,
		"messages": map[string]any{
			"control_plane_quorum":     ControlPlaneQuorumReason,
			"hostname_requires_public": HostnameRequiresPublicReason,
			"disruption_budget_zero":   DisruptionBudgetZeroReason,
			"schedule_required":        ScheduleRequiredReason,
			"schedule_only_cronjob":    ScheduleOnlyCronJobReason,
			"schedule_format":          ScheduleFormatReason,
			"retries_only_jobs":        RetriesOnlyJobsReason,
			"keeps_running_only":       KeepsRunningOnlyReason,
			"autoscale_range":          AutoscaleRangeReason,
			"probe_http_path":          ProbeHTTPPathReason,
			"port_duplicate":           PortDuplicateReason,
			"port_name_duplicate":      PortNameDuplicateReason,
			"port_eighty_first":        PortEightyFirstReason,
		},
		"control_plane_nodes_default": cpDefaults,
	}
}

// containsCloud reports whether c is one of DesignContractClouds.
func containsCloud(c CloudProvider) bool {
	for _, x := range DesignContractClouds {
		if x == c {
			return true
		}
	}
	return false
}

// normalise round-trips a value through JSON so two renderings compare as plain data.
func normalise(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return out
}

// TestDesignContractFixture locks the Go half of the design contract against the fixture the TS half
// is checked against too. Run with -update-design-contract after an intentional change, then run the
// console's design-contract test: it must produce the same file from the TS side.
func TestDesignContractFixture(t *testing.T) {
	got := buildDesignContract(t)
	if *updateDesignContract {
		b, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if err := os.MkdirAll(filepath.Dir(designContractFixture), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(designContractFixture, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	raw, err := os.ReadFile(designContractFixture)
	if err != nil {
		t.Fatalf("read %s (regenerate with -update-design-contract): %v", designContractFixture, err)
	}
	var want any
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatalf("parse %s: %v", designContractFixture, err)
	}
	if !reflect.DeepEqual(normalise(t, got), want) {
		b, _ := json.MarshalIndent(got, "", "  ")
		t.Errorf("the Go design contract differs from %s. If the change is intended, rerun with -update-design-contract and make the TS half (apps/console/lib/validations/design-contract.ts) match.\nGo renders:\n%s", designContractFixture, b)
	}
}

// TestDesignContractSnapshotsStayByteIdentical: a service and a cluster that set none of the
// contract fields serialise exactly as they did before the fields existed, so no stored snapshot or
// render golden moves.
func TestDesignContractSnapshotsStayByteIdentical(t *testing.T) {
	svc, err := json.Marshal(ProjectServiceConfig{Name: "api", Type: ServiceWorkloadTypeDeployment})
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"schedule", "retries", "readiness_probe", "liveness_probe", "disruption_budget", "autoscale", "public", "hostname", "secret_env"} {
		if strings.Contains(string(svc), `"`+key+`"`) {
			t.Errorf("unset %s is serialised: %s", key, svc)
		}
	}
	cl, err := json.Marshal(ProjectClusterConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(cl), "control_plane_nodes") {
		t.Errorf("unset control_plane_nodes is serialised: %s", cl)
	}
}

// TestDesignContractPublicIsTriState: an explicit false survives the round trip, distinct from the
// absent key that an older snapshot carries (the migration rule in ProjectServiceConfig.Public).
func TestDesignContractPublicIsTriState(t *testing.T) {
	no := false
	b, err := json.Marshal(ProjectServiceConfig{Name: "api", Public: &no})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"public":false`) {
		t.Fatalf("explicit public=false was dropped: %s", b)
	}
	var back ProjectServiceConfig
	if err := json.Unmarshal([]byte(`{"name":"api"}`), &back); err != nil {
		t.Fatal(err)
	}
	if back.Public != nil {
		t.Errorf("an absent public decoded as %v, want nil", *back.Public)
	}
}

// TestDefaultControlPlaneNodes pins GP-D1-12's defaults.
func TestDefaultControlPlaneNodes(t *testing.T) {
	cases := []struct {
		cloud CloudProvider
		stage EnvironmentStage
		want  int
	}{
		{CloudProviderHetzner, EnvironmentStageProduction, 3},
		{CloudProviderHetzner, EnvironmentStageStaging, 1},
		{CloudProviderHetzner, EnvironmentStageDevelopment, 1},
		{CloudProviderAws, EnvironmentStageProduction, 0},
	}
	for _, c := range cases {
		if got := DefaultControlPlaneNodes(c.cloud, c.stage); got != c.want {
			t.Errorf("DefaultControlPlaneNodes(%s, %s) = %d, want %d", c.cloud, c.stage, got, c.want)
		}
	}
	if DesignFieldUnavailableReason("cluster", "control_plane_nodes", CloudProviderHetzner) != "" {
		t.Error("Hetzner must honour control_plane_nodes")
	}
	if DesignFieldUnavailableReason("cluster", "control_plane_nodes", CloudProviderAws) == "" {
		t.Error("AWS must state why it cannot honour control_plane_nodes")
	}
}
