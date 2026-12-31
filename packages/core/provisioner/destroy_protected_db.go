// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"errors"
	"fmt"
	"sort"
	"strings"

	tfjson "github.com/hashicorp/terraform-json"
)

// ErrDatabaseDeletionProtected reports that a teardown would delete a database whose deletion
// protection is still on. The templates turn protection on for production-stage databases, and a
// protected database cannot be deleted: the cloud (RDS) or OpenTofu itself (Cloud SQL) refuses, but
// only when the destroy reaches it, after everything that does not depend on it has already gone.
// So the teardown is refused before it starts, and the remedy is the reviewed step that turns
// protection off: an apply with the variable the error names set to false.
var ErrDatabaseDeletionProtected = errors.New("a database in this environment has deletion protection on")

// protectedDatabase is one database a teardown would delete while its deletion protection is on.
type protectedDatabase struct {
	Address string
	Type    string
}

// deletionProtectionVariable names, per database type, the Alethia template variable that turns its
// protection off. aws_db_instance is in no Alethia template; it is here for a bring-your-own IaC
// repository, whose own variable the refusal cannot know, so the message names the templates' one
// only as an example.
var deletionProtectionVariable = map[string]string{
	"aws_rds_cluster":              "rds_deletion_protection",
	"aws_db_instance":              "rds_deletion_protection",
	"google_sql_database_instance": "cloud_sql_deletion_protection",
}

// isDeletionProtected reports whether a database resource's attribute values say it refuses
// deletion. RDS carries `deletion_protection`; Cloud SQL carries the OpenTofu-side
// `deletion_protection` and the API-side `settings[0].deletion_protection_enabled`, either of which
// refuses the delete. Any other type is never protected here.
func isDeletionProtected(resourceType string, values map[string]interface{}) bool {
	if _, known := deletionProtectionVariable[resourceType]; !known || values == nil {
		return false
	}
	if on, _ := values["deletion_protection"].(bool); on {
		return true
	}
	if resourceType == "google_sql_database_instance" {
		if settings, ok := values["settings"].([]interface{}); ok && len(settings) > 0 {
			if s, ok := settings[0].(map[string]interface{}); ok {
				if on, _ := s["deletion_protection_enabled"].(bool); on {
					return true
				}
			}
		}
	}
	return false
}

// protectedDatabasesInState lists the managed database resources in st whose deletion protection is
// on, sorted by address. A nil state has none.
func protectedDatabasesInState(st *tfjson.State) []protectedDatabase {
	if st == nil || st.Values == nil {
		return nil
	}
	var out []protectedDatabase
	var walk func(m *tfjson.StateModule)
	walk = func(m *tfjson.StateModule) {
		if m == nil {
			return
		}
		for _, r := range m.Resources {
			if r == nil || r.Mode != tfjson.ManagedResourceMode {
				continue
			}
			if isDeletionProtected(r.Type, r.AttributeValues) {
				out = append(out, protectedDatabase{Address: r.Address, Type: r.Type})
			}
		}
		for _, c := range m.ChildModules {
			walk(c)
		}
	}
	walk(st.Values.RootModule)
	sort.Slice(out, func(i, j int) bool { return out[i].Address < out[j].Address })
	return out
}

// protectedDatabasesInPlan lists the database resources plan deletes whose prior values have
// deletion protection on, sorted by address. A nil plan has none.
func protectedDatabasesInPlan(plan *tfjson.Plan) []protectedDatabase {
	if plan == nil {
		return nil
	}
	var out []protectedDatabase
	for _, rc := range plan.ResourceChanges {
		if rc == nil || rc.Change == nil || rc.Mode != tfjson.ManagedResourceMode || (!rc.Change.Actions.Delete() && !rc.Change.Actions.Replace()) {
			continue
		}
		before, _ := rc.Change.Before.(map[string]interface{})
		if isDeletionProtected(rc.Type, before) {
			out = append(out, protectedDatabase{Address: rc.Address, Type: rc.Type})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Address < out[j].Address })
	return out
}

// protectedDatabasesError is the refusal for a teardown that would delete dbs, naming each database
// and the variable that turns its protection off. Nil when dbs is empty.
func protectedDatabasesError(dbs []protectedDatabase) error {
	if len(dbs) == 0 {
		return nil
	}
	addrs := make([]string, 0, len(dbs))
	vars := map[string]bool{}
	for _, d := range dbs {
		addrs = append(addrs, d.Address)
		vars[deletionProtectionVariable[d.Type]] = true
	}
	names := make([]string, 0, len(vars))
	for v := range vars {
		names = append(names, v)
	}
	sort.Strings(names)
	return fmt.Errorf("%w: %s. Nothing was destroyed. To tear it down, first turn its deletion protection off with a reviewed apply (with Alethia's templates: set %s to false in the database's provider_config), plan and apply that, then plan the teardown again. Alethia's templates still take a final snapshot when the database is deleted",
		ErrDatabaseDeletionProtected, strings.Join(addrs, ", "), strings.Join(names, " / "))
}
