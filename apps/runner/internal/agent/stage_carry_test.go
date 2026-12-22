// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestStagePayloadsCarryEveryRuntimeField pins the sandbox boundary against the defect class behind a
// resource-group-scoped Azure deploy creating its own resource group (beta run 2026-12-22): the field
// the runner set from the connection, ProjectConfig.CloudResourceGroup, is `json:"-"`, so the stage
// payload — which crosses into the sandbox as JSON — dropped it, and the template saw no group.
//
// Every `json:"-"` field of ProjectConfig is runtime state the payload must carry explicitly. This
// derives that list from the struct, so a field added there later fails here until each payload
// carries it or this test records why it does not.
func TestStagePayloadsCarryEveryRuntimeField(t *testing.T) {
	var runtime []string
	pc := reflect.TypeOf(types.ProjectConfig{})
	for i := 0; i < pc.NumField(); i++ {
		if pc.Field(i).Tag.Get("json") == "-" {
			runtime = append(runtime, pc.Field(i).Name)
		}
	}
	if len(runtime) < 4 {
		t.Fatalf("found %d json:\"-\" fields on ProjectConfig (%v); the walk is broken", len(runtime), runtime)
	}

	// Why a payload may leave a runtime field behind — each a decision, not an omission.
	notCarried := map[string]map[string]string{
		"stageDestroyPayload":     {"GitProviders": "a teardown clones nothing"},
		"stageClusterKeysPayload": {"GitProviders": "reads cluster keys only", "ConnectorCredentials": "blanked on purpose: the stage needs none"},
	}
	payloads := map[string]reflect.Type{
		"stageDeployPayload":      reflect.TypeOf(stageDeployPayload{}),
		"stageDestroyPayload":     reflect.TypeOf(stageDestroyPayload{}),
		"stageDriftPayload":       reflect.TypeOf(stageDriftPayload{}),
		"stageClusterKeysPayload": reflect.TypeOf(stageClusterKeysPayload{}),
	}
	for name, typ := range payloads {
		for _, field := range runtime {
			if _, ok := typ.FieldByName(field); ok {
				continue
			}
			if _, why := notCarried[name][field]; why {
				continue
			}
			t.Errorf("%s does not carry ProjectConfig.%s, which JSON drops at the sandbox boundary", name, field)
		}
	}
}

// TestStagePayloadCarriesTheResourceGroupAcrossJSON pins the round trip itself: the group survives
// marshalling, and the stage puts it back on the config the template is rendered from.
func TestStagePayloadCarriesTheResourceGroupAcrossJSON(t *testing.T) {
	vc := &types.ProjectConfig{CloudAccountID: "sub", CloudResourceGroup: "team-payments"}
	p := buildClusterKeysPayload(vc, "azure", "aks", "job")
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"cloud_resource_group":"team-payments"`) {
		t.Fatalf("payload JSON lacks the group: %s", raw)
	}
	var back stageDeployPayload
	if err := json.Unmarshal([]byte(`{"project_config":{},"cloud_account_id":"sub","cloud_resource_group":"team-payments"}`), &back); err != nil {
		t.Fatal(err)
	}
	if back.CloudResourceGroup != "team-payments" || back.ProjectConfig.CloudResourceGroup != "" {
		t.Fatalf("decoded payload = %+v", back)
	}
}
