// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// TestProviderTfvars_GlobalTableWithReplicasIsMarkedGlobal pins the hop that made every AWS design
// with a replicated DynamoDB table unplannable. The root's ddb_global_table_configuration types
// `table_type = optional(string, "regional")`, and modules/dynamodb refuses a table that lists
// replicas unless table_type is "global". The emitter sent the replicas but never the table_type,
// so the entry defaulted to "regional" and the plan failed on the module's own validation.
//
// The module's contract is that table_type == "global" exactly when replicas is non-empty, so the
// emitter marks a global table global exactly when it emits replicas. A regional table, and a
// global table with no regions chosen, keep the entry they had before.
func TestProviderTfvars_GlobalTableWithReplicasIsMarkedGlobal(t *testing.T) {
	cfg := &types.ProjectConfig{
		NosqlTables: []types.ProjectNosqlConfig{
			{Name: "sessions", TableType: types.NosqlTableTypeGlobal, PartitionKey: "pk", GlobalReplicas: []string{"eu-west-1"}},
			{Name: "orders", TableType: types.NosqlTableTypeStandard, PartitionKey: "pk"},
			{Name: "drafts", TableType: types.NosqlTableTypeGlobal, PartitionKey: "pk"},
			// provider_config must not be able to undo the marker: "regional" with replicas is
			// exactly the shape the module refuses.
			{
				Name: "ledger", TableType: types.NosqlTableTypeGlobal, PartitionKey: "pk",
				GlobalReplicas: []string{"eu-central-1"},
				ProviderConfig: map[string]any{"table_type": "regional"},
			},
		},
	}
	tf := (&awsProvider{}).ProviderTfvars(cfg)

	if tf["ddb_global_create"] != true {
		t.Fatalf("ddb_global_create = %v, want true", tf["ddb_global_create"])
	}
	global, _ := tf["ddb_global_table_configuration"].([]map[string]interface{})
	if len(global) != 3 {
		t.Fatalf("global tables = %d, want 3", len(global))
	}
	bySuffix := map[string]map[string]interface{}{}
	for _, e := range global {
		bySuffix[e["table_name_suffix"].(string)] = e
	}
	for _, name := range []string{"sessions", "ledger"} {
		if got := bySuffix[name]["table_type"]; got != "global" {
			t.Errorf("%s: table_type = %v, want \"global\" — a table with replicas and no table_type "+
				"defaults to \"regional\" in the root, and modules/dynamodb refuses replicas on it", name, got)
		}
	}
	if got, present := bySuffix["drafts"]["table_type"]; present {
		t.Errorf("drafts (global, no replicas): table_type = %v, want it absent — the entry must stay "+
			"as it was, since the module refuses a global table with no replicas", got)
	}

	regional, _ := tf["ddb_table_configuration"].([]map[string]interface{})
	if len(regional) != 1 {
		t.Fatalf("regional tables = %d, want 1", len(regional))
	}
	if got, present := regional[0]["table_type"]; present {
		t.Errorf("regional table: table_type = %v, want it absent — ddb_table_configuration has no such attribute", got)
	}
}
