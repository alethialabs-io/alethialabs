// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A teardown of an environment whose database still has deletion protection on is refused before
// anything changes (destroy_protected_db.go): planning it, and running it, both stop with
// ErrDatabaseDeletionProtected and name the variable that turns protection off.

package provisioner

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// protectedDBTofuScript is a `tofu` stand-in whose state read (`show -json` with no plan file) and
// plan read (with a plan file) report the resource RESOURCEJSON (a state resource) and CHANGEJSON (a
// resource change). `plan` exits 2 (changes); `apply` and `destroy` succeed.
const protectedDBTofuScript = `#!/bin/sh
printf '%s\n' "$*" >> "LOGPATH"
case "$1" in
  version)
    echo '{"terraform_version":"` + tofu.DefaultIaCVersion + `","platform":"linux_amd64","provider_selections":{},"terraform_outdated":false}'
    ;;
  output)
    echo '{}'
    ;;
  plan)
    exit 2
    ;;
  show)
    if [ -n "$4" ]; then
      echo '{"format_version":"1.2","terraform_version":"1.9.0","resource_changes":[CHANGEJSON]}'
    else
      echo '{"format_version":"1.0","terraform_version":"1.9.0","values":{"root_module":{"child_modules":[{"address":"module.rds_maindb[0]","resources":[RESOURCEJSON]}]}}}'
    fi
    ;;
esac
exit 0
`

const (
	protectedCluster   = `{"address":"module.rds_maindb[0].module.aurora_serverless_v2.aws_rds_cluster.primary[0]","mode":"managed","type":"aws_rds_cluster","name":"primary","index":0,"provider_name":"registry.opentofu.org/hashicorp/aws","values":{"deletion_protection":true}}`
	unprotectedCluster = `{"address":"module.rds_maindb[0].module.aurora_serverless_v2.aws_rds_cluster.primary[0]","mode":"managed","type":"aws_rds_cluster","name":"primary","index":0,"provider_name":"registry.opentofu.org/hashicorp/aws","values":{"deletion_protection":false}}`
	protectedChange    = `{"address":"module.cloud_sql[0].google_sql_database_instance.this","mode":"managed","type":"google_sql_database_instance","name":"this","provider_name":"registry.opentofu.org/hashicorp/google","change":{"actions":["delete"],"before":{"deletion_protection":false,"settings":[{"deletion_protection_enabled":true}]},"after":null}}`
	unprotectedChange  = `{"address":"module.cloud_sql[0].google_sql_database_instance.this","mode":"managed","type":"google_sql_database_instance","name":"this","provider_name":"registry.opentofu.org/hashicorp/google","change":{"actions":["delete"],"before":{"deletion_protection":false,"settings":[{"deletion_protection_enabled":false}]},"after":null}}`
)

// protectedDBTofu returns protectedDBTofuScript reporting resource in state and change in the plan.
func protectedDBTofu(resource, change string) string {
	return strings.NewReplacer("RESOURCEJSON", resource, "CHANGEJSON", change).Replace(protectedDBTofuScript)
}

// TestIsDeletionProtected pins which attribute values refuse deletion, per database type.
func TestIsDeletionProtected(t *testing.T) {
	cases := []struct {
		name   string
		typ    string
		values map[string]interface{}
		want   bool
	}{
		{"rds cluster on", "aws_rds_cluster", map[string]interface{}{"deletion_protection": true}, true},
		{"rds cluster off", "aws_rds_cluster", map[string]interface{}{"deletion_protection": false}, false},
		{"rds instance on", "aws_db_instance", map[string]interface{}{"deletion_protection": true}, true},
		{"cloud sql tofu-side on", "google_sql_database_instance", map[string]interface{}{"deletion_protection": true}, true},
		{"cloud sql api-side on", "google_sql_database_instance", map[string]interface{}{"settings": []interface{}{map[string]interface{}{"deletion_protection_enabled": true}}}, true},
		{"cloud sql both off", "google_sql_database_instance", map[string]interface{}{"deletion_protection": false, "settings": []interface{}{map[string]interface{}{"deletion_protection_enabled": false}}}, false},
		{"unknown value is not on", "aws_rds_cluster", map[string]interface{}{"deletion_protection": nil}, false},
		{"another type is never protected here", "aws_instance", map[string]interface{}{"deletion_protection": true}, false},
		{"nil values", "aws_rds_cluster", nil, false},
	}
	for _, c := range cases {
		if got := isDeletionProtected(c.typ, c.values); got != c.want {
			t.Errorf("%s: isDeletionProtected = %v, want %v", c.name, got, c.want)
		}
	}
}

// TestProtectedDatabasesInPlanReadsOnlyDeletions pins that a database the plan keeps is not a
// reason to refuse, and that a replacement (which deletes) is.
func TestProtectedDatabasesInPlanReadsOnlyDeletions(t *testing.T) {
	before := map[string]interface{}{"deletion_protection": true}
	plan := &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{
		{Address: "b.update", Mode: tfjson.ManagedResourceMode, Type: "aws_rds_cluster", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionUpdate}, Before: before}},
		{Address: "c.replace", Mode: tfjson.ManagedResourceMode, Type: "aws_rds_cluster", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionDelete, tfjson.ActionCreate}, Before: before}},
		{Address: "a.delete", Mode: tfjson.ManagedResourceMode, Type: "aws_db_instance", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionDelete}, Before: before}},
		{Address: "d.data", Mode: tfjson.DataResourceMode, Type: "aws_rds_cluster", Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionDelete}, Before: before}},
	}}
	got := protectedDatabasesInPlan(plan)
	if len(got) != 2 || got[0].Address != "a.delete" || got[1].Address != "c.replace" {
		t.Fatalf("protected = %+v, want a.delete and c.replace, sorted", got)
	}
	if protectedDatabasesInPlan(nil) != nil || protectedDatabasesInState(nil) != nil {
		t.Fatal("a nil plan or state has no protected database")
	}
}

// TestProtectedDatabasesErrorNamesTheRemedy pins the refusal's text: every address, the variable for
// each cloud, and that nothing was destroyed. Empty input is no error.
func TestProtectedDatabasesErrorNamesTheRemedy(t *testing.T) {
	if err := protectedDatabasesError(nil); err != nil {
		t.Fatalf("no protected database must be no error, got %v", err)
	}
	err := protectedDatabasesError([]protectedDatabase{
		{Address: "module.rds_maindb[0].x", Type: "aws_rds_cluster"},
		{Address: "module.cloud_sql[0].y", Type: "google_sql_database_instance"},
	})
	if !errors.Is(err, ErrDatabaseDeletionProtected) {
		t.Fatalf("want ErrDatabaseDeletionProtected, got %v", err)
	}
	for _, want := range []string{"module.rds_maindb[0].x", "module.cloud_sql[0].y", "rds_deletion_protection", "cloud_sql_deletion_protection", "Nothing was destroyed"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("refusal %q does not name %q", err, want)
		}
	}
}

// TestRunDestroyPlanRefusesToDeleteAProtectedDatabase pins that planning a teardown which deletes a
// protected database fails with the typed refusal instead of handing back a plan that would fail
// half-way when applied.
func TestRunDestroyPlanRefusesToDeleteAProtectedDatabase(t *testing.T) {
	argv := provFakeTofu(t, protectedDBTofu(unprotectedCluster, protectedChange))
	_, err := RunDestroyPlan(context.Background(), DestroyParams{
		DryRun:        true,
		ProjectConfig: provConfig(),
		Provider:      "gcp",
		TemplatesDir:  provTemplates(t),
		StateBackend:  provBackend(t),
		Stdout:        io.Discard,
		Stderr:        io.Discard,
	})
	if !errors.Is(err, ErrDatabaseDeletionProtected) {
		t.Fatalf("want ErrDatabaseDeletionProtected, got %v\nargv:\n%s", err, argv())
	}
	if !strings.Contains(err.Error(), "cloud_sql_deletion_protection") {
		t.Errorf("the refusal must name the GCP variable: %v", err)
	}
}

// TestRunDestroyPlanPlansAnUnprotectedDatabase is the control: the same plan with protection off is
// returned.
func TestRunDestroyPlanPlansAnUnprotectedDatabase(t *testing.T) {
	argv := provFakeTofu(t, protectedDBTofu(unprotectedCluster, unprotectedChange))
	plan, err := RunDestroyPlan(context.Background(), DestroyParams{
		DryRun:        true,
		ProjectConfig: provConfig(),
		Provider:      "gcp",
		TemplatesDir:  provTemplates(t),
		StateBackend:  provBackend(t),
		Stdout:        io.Discard,
		Stderr:        io.Discard,
	})
	if err != nil || plan == nil {
		t.Fatalf("RunDestroyPlan: plan=%v err=%v\nargv:\n%s", plan, err, argv())
	}
}

// TestRunDestroyRefusesAProtectedDatabaseBeforeAnyChange pins that a teardown with a protected
// database in state refuses before it unregisters the cluster or runs any destroy or apply, so the
// control plane and the cloud stay in step and nothing is half torn down.
func TestRunDestroyRefusesAProtectedDatabaseBeforeAnyChange(t *testing.T) {
	var unregisters atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/cli/clusters") {
			unregisters.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)

	argv := provFakeTofu(t, protectedDBTofu(protectedCluster, unprotectedChange))
	err := RunDestroy(context.Background(), DestroyParams{
		ApiClient:     api.NewClient("test-token"),
		ProjectConfig: provConfig(),
		Provider:      "aws",
		TemplatesDir:  provTemplates(t),
		StateBackend:  provBackend(t),
		Stdout:        io.Discard,
		Stderr:        io.Discard,
	})
	if !errors.Is(err, ErrDatabaseDeletionProtected) {
		t.Fatalf("want ErrDatabaseDeletionProtected, got %v\nargv:\n%s", err, argv())
	}
	if !strings.Contains(err.Error(), "rds_deletion_protection") {
		t.Errorf("the refusal must name the AWS variable: %v", err)
	}
	if n := unregisters.Load(); n != 0 {
		t.Errorf("the cluster was unregistered %d time(s) before the refusal", n)
	}
	if len(argvLines(argv(), "destroy")) != 0 || len(argvLines(argv(), "apply")) != 0 {
		t.Fatalf("a refused teardown ran destroy or apply; argv:\n%s", argv())
	}
}

// TestRunDestroyTearsDownAnUnprotectedDatabase is the control: with protection off the teardown
// unregisters the cluster and runs `tofu destroy`.
func TestRunDestroyTearsDownAnUnprotectedDatabase(t *testing.T) {
	var unregisters atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/cli/clusters") {
			unregisters.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)

	argv := provFakeTofu(t, protectedDBTofu(unprotectedCluster, unprotectedChange))
	err := RunDestroy(context.Background(), DestroyParams{
		ApiClient:     api.NewClient("test-token"),
		ProjectConfig: provConfig(),
		Provider:      "aws",
		TemplatesDir:  provTemplates(t),
		StateBackend:  provBackend(t),
		Stdout:        io.Discard,
		Stderr:        io.Discard,
	})
	if err != nil {
		t.Fatalf("RunDestroy: %v\nargv:\n%s", err, argv())
	}
	if n := unregisters.Load(); n != 1 {
		t.Errorf("want one unregister, got %d", n)
	}
	if len(argvLines(argv(), "destroy")) == 0 {
		t.Fatalf("an unprotected teardown must run `tofu destroy`; argv:\n%s", argv())
	}
}
