// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"encoding/json"
	"reflect"
	"slices"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The runner/console contract for `resource_name` (projects.resource_name). The console puts the key on
// a job's snapshot only for a project created since the column existed, and a runner without
// types.RunnerCapabilityProjectResourceName is refused such a job, never served it stripped
// (apps/console/lib/runners/snapshot-capabilities.ts refusalForRunner). The shared fixtures are an older
// project's snapshot and a new one's.

// releasedRunnerConfig is types.ProjectConfig as a runner built before resource_name has it: every
// field but ResourceName. Built by reflection so it follows every other field of the real struct.
func releasedRunnerConfig(t *testing.T) reflect.Type {
	t.Helper()
	real := reflect.TypeOf(types.ProjectConfig{})
	var fields []reflect.StructField
	found := false
	for i := 0; i < real.NumField(); i++ {
		f := real.Field(i)
		if f.Name == "ResourceName" {
			found = true
			continue
		}
		fields = append(fields, f)
	}
	if !found {
		t.Fatal("types.ProjectConfig has no ResourceName field: this contract test no longer describes anything")
	}
	return reflect.StructOf(fields)
}

// decodeAsReleasedRunner strict-decodes snapshot's top level the way a released runner's
// assertNoUnknownSnapshotKeys does: the console-only root keys dropped, then DisallowUnknownFields.
func decodeAsReleasedRunner(t *testing.T, snapshot map[string]any) error {
	t.Helper()
	checked := make(map[string]any, len(snapshot))
	for k, v := range snapshot {
		checked[k] = v
	}
	for _, k := range consoleOnlySnapshotKeys[""] {
		delete(checked, k)
	}
	data, err := json.Marshal(checked)
	if err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(reflect.New(releasedRunnerConfig(t)).Interface())
}

// TestResourceName_AReleasedRunnerStillDecodesAnOlderProjectsJob: an older project's snapshot carries no
// resource_name, so a runner built before the key decodes it exactly as before.
func TestResourceName_AReleasedRunnerStillDecodesAnOlderProjectsJob(t *testing.T) {
	old := snapshotFixture(t, "without-project-resource-name.json")
	if _, ok := old["resource_name"]; ok {
		t.Fatal("the older project's fixture carries resource_name")
	}
	if err := decodeAsReleasedRunner(t, old); err != nil {
		t.Fatalf("a released runner refuses an older project's snapshot: %v", err)
	}
	if err := assertNoUnknownSnapshotKeys(old); err != nil {
		t.Fatalf("this runner refuses an older project's snapshot: %v", err)
	}
}

// TestResourceName_AReleasedRunnerCannotDecodeANewProjectsJob: the key fails a released runner's strict
// decode, which is why the console refuses such a job to it rather than serving it.
func TestResourceName_AReleasedRunnerCannotDecodeANewProjectsJob(t *testing.T) {
	fresh := snapshotFixture(t, "with-project-resource-name.json")
	if err := decodeAsReleasedRunner(t, fresh); err == nil {
		t.Fatal("a released runner decoded resource_name: the capability gate would be unnecessary, or the decode is not strict")
	}
}

// TestResourceName_ThisRunnerReadsItAndAdvertisesTheCapability: this build models the key and says so.
func TestResourceName_ThisRunnerReadsItAndAdvertisesTheCapability(t *testing.T) {
	fresh := snapshotFixture(t, "with-project-resource-name.json")
	if err := assertNoUnknownSnapshotKeys(fresh); err != nil {
		t.Fatalf("strict decode of a snapshot carrying resource_name: %v", err)
	}
	data, err := json.Marshal(fresh)
	if err != nil {
		t.Fatal(err)
	}
	var cfg types.ProjectConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.ResourceName != "plashtaniya" {
		t.Fatalf("ResourceName = %q, want plashtaniya", cfg.ResourceName)
	}
	if !slices.Contains(types.RunnerSnapshotCapabilities, types.RunnerCapabilityProjectResourceName) ||
		types.RunnerCapabilityProjectResourceName != "project-resource-name" {
		t.Fatal("this build reads resource_name but does not advertise project-resource-name")
	}
}
