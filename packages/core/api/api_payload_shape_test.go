// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// capture records the one request a client made, so a test can assert on the URL
// the client built and the body it sent.
type capture struct {
	path  string
	query string
	body  map[string]interface{}
}

// newCapturingClient returns a client whose control plane records the request and
// answers with the supplied JSON body.
func newCapturingClient(t *testing.T, got *capture, respond string) *Client {
	t.Helper()
	isolateConfigDir(t)
	return newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.path = r.URL.Path
		got.query = r.URL.RawQuery
		raw, _ := io.ReadAll(r.Body)
		if len(raw) > 0 {
			_ = json.Unmarshal(raw, &got.body)
		}
		w.Write([]byte(respond))
	}))
}

// TestQueueJobWithParams_SendsEveryOptionalField asserts each optional field is put
// on the wire only when set, under the snake_case key the control plane expects.
func TestQueueJobWithParams_SendsEveryOptionalField(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"job":{"id":"j-1","status":"QUEUED"}}`)

	job, err := client.QueueJobWithParams(QueueJobParams{
		JobType:          "DEPLOY",
		ConfigurationID:  "p-1",
		CloudIdentityID:  "ci-1",
		AssignedRunnerID: "rn-1",
		PlanJobID:        "j-0",
		EnvironmentID:    "env-1",
		ConfigSnapshot:   map[string]interface{}{"region": "eu-central-1"},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if job == nil || job.ID != "j-1" {
		t.Fatalf("unexpected job: %+v", job)
	}
	if got.path != "/api/jobs" {
		t.Errorf("unexpected path: %s", got.path)
	}

	want := map[string]string{
		"job_type":           "DEPLOY",
		"configuration_id":   "p-1",
		"cloud_identity_id":  "ci-1",
		"assigned_runner_id": "rn-1",
		"plan_job_id":        "j-0",
		"environment_id":     "env-1",
	}
	for key, value := range want {
		if got.body[key] != value {
			t.Errorf("expected %s=%q, got %v", key, value, got.body[key])
		}
	}
	snapshot, ok := got.body["config_snapshot"].(map[string]interface{})
	if !ok || snapshot["region"] != "eu-central-1" {
		t.Errorf("expected the config snapshot on the wire, got %v", got.body["config_snapshot"])
	}
}

// TestQueueJobWithParams_OmitsUnsetFields asserts an unset optional field is absent
// rather than sent empty, so the server applies its own default.
func TestQueueJobWithParams_OmitsUnsetFields(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"job":{"id":"j-1"}}`)

	if _, err := client.QueueJobWithParams(QueueJobParams{JobType: "PLAN"}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, key := range []string{
		"configuration_id", "cloud_identity_id", "assigned_runner_id",
		"plan_job_id", "environment_id", "config_snapshot",
	} {
		if _, present := got.body[key]; present {
			t.Errorf("expected %s to be omitted, got %v", key, got.body[key])
		}
	}
}

// TestAddGrant_OptionalFieldsAreOmittedOrSent covers both halves of every optional
// grant field: present when set, absent when empty.
func TestAddGrant_OptionalFieldsAreOmittedOrSent(t *testing.T) {
	tests := []struct {
		name    string
		params  AddGrantParams
		want    map[string]string
		omitted []string
	}{
		{
			name: "role grant, org-wide",
			params: AddGrantParams{
				PrincipalType: "user", PrincipalID: "u-1",
			},
			want:    map[string]string{"principal_type": "user", "principal_id": "u-1"},
			omitted: []string{"effect", "role_id", "permission_key", "resource_type", "resource_id"},
		},
		{
			name: "explicit deny on a scoped permission",
			params: AddGrantParams{
				PrincipalType: "team", PrincipalID: "t-1", Effect: "deny",
				PermissionKey: "project:delete", ResourceType: "project", ResourceID: "p-1",
			},
			want: map[string]string{
				"principal_type": "team", "principal_id": "t-1", "effect": "deny",
				"permission_key": "project:delete", "resource_type": "project", "resource_id": "p-1",
			},
			omitted: []string{"role_id"},
		},
		{
			name: "role binding",
			params: AddGrantParams{
				PrincipalType: "user", PrincipalID: "u-2", Effect: "allow", RoleID: "r-1",
			},
			want:    map[string]string{"role_id": "r-1", "effect": "allow"},
			omitted: []string{"permission_key", "resource_type", "resource_id"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"grant":{"id":"g-1"}}`)

			grant, _, err := client.AddGrant(tt.params)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if grant == nil || grant.ID != "g-1" {
				t.Fatalf("unexpected grant: %+v", grant)
			}
			for key, value := range tt.want {
				if got.body[key] != value {
					t.Errorf("expected %s=%q, got %v", key, value, got.body[key])
				}
			}
			for _, key := range tt.omitted {
				if _, present := got.body[key]; present {
					t.Errorf("expected %s to be omitted, got %v", key, got.body[key])
				}
			}
		})
	}
}

// TestSetFleetPool_SendsOnlyTheSetFields asserts a nil update field is left off the
// wire so the stored pool config survives an update of its neighbours.
func TestSetFleetPool_SendsOnlyTheSetFields(t *testing.T) {
	warmMin, maxRunners, slots := 2, 9, 3
	enabled := true
	channel, version := "stable", "1.4.0"

	tests := []struct {
		name    string
		update  FleetPoolUpdate
		want    []string
		omitted []string
	}{
		{
			name:    "every field",
			update:  FleetPoolUpdate{WarmMin: &warmMin, Max: &maxRunners, SlotsPerRunner: &slots, Enabled: &enabled, Channel: &channel, Version: &version},
			want:    []string{"warm_min", "max", "slots_per_runner", "enabled", "channel", "version"},
			omitted: nil,
		},
		{
			name:    "capacity only",
			update:  FleetPoolUpdate{WarmMin: &warmMin, Max: &maxRunners},
			want:    []string{"warm_min", "max"},
			omitted: []string{"slots_per_runner", "enabled", "channel", "version"},
		},
		{
			name:    "nothing set",
			update:  FleetPoolUpdate{},
			want:    nil,
			omitted: []string{"warm_min", "max", "slots_per_runner", "enabled", "channel", "version"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"pool":{"provider":"aws","warm_min":2}}`)

			pool, err := client.SetFleetPool("aws", tt.update)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if pool == nil || pool.Provider != "aws" {
				t.Fatalf("unexpected pool: %+v", pool)
			}
			if got.path != "/api/cli/fleet/aws" {
				t.Errorf("unexpected path: %s", got.path)
			}
			for _, key := range tt.want {
				if _, present := got.body[key]; !present {
					t.Errorf("expected %s on the wire", key)
				}
			}
			for _, key := range tt.omitted {
				if _, present := got.body[key]; present {
					t.Errorf("expected %s to be omitted, got %v", key, got.body[key])
				}
			}
		})
	}
}

// TestCreateProject_OptionalFields asserts the optional authoring fields reach the
// wire only when the caller supplied them.
func TestCreateProject_OptionalFields(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"project":{"id":"p-1","project_name":"web"}}`)

	project, err := client.CreateProject(CreateProjectParams{
		ProjectName:     "web",
		Region:          "eu-central-1",
		CloudIdentityID: "ci-1",
		Stage:           "production",
		IacVersion:      "1.9.0",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if project == nil || project.ID != "p-1" {
		t.Fatalf("unexpected project: %+v", project)
	}
	want := map[string]string{
		"project_name":      "web",
		"region":            "eu-central-1",
		"cloud_identity_id": "ci-1",
		"stage":             "production",
		"iac_version":       "1.9.0",
	}
	for key, value := range want {
		if got.body[key] != value {
			t.Errorf("expected %s=%q, got %v", key, value, got.body[key])
		}
	}
}

// TestAddEnvironment_InheritsWhenUnset asserts an empty stage/region is omitted so
// the environment inherits the project's, and sent verbatim when given.
func TestAddEnvironment_InheritsWhenUnset(t *testing.T) {
	tests := []struct {
		name    string
		stage   string
		region  string
		omitted []string
	}{
		{name: "inherit both", omitted: []string{"stage", "region"}},
		{name: "explicit region", stage: "production", region: "us-east-1"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"environment":{"id":"e-1","name":"staging"}}`)

			env, err := client.AddEnvironment(AddEnvironmentParams{Project: "web", Name: "staging", Stage: tt.stage, Region: tt.region})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if env == nil || env.Name != "staging" {
				t.Fatalf("unexpected environment: %+v", env)
			}
			if got.body["name"] != "staging" {
				t.Errorf("expected the environment name on the wire, got %v", got.body["name"])
			}
			for _, key := range tt.omitted {
				if _, present := got.body[key]; present {
					t.Errorf("expected %s to be omitted, got %v", key, got.body[key])
				}
			}
			if tt.region != "" && got.body["region"] != tt.region {
				t.Errorf("expected region=%q, got %v", tt.region, got.body["region"])
			}
		})
	}
}

// TestAddComponent_NilFieldsBecomeAnEmptyObject asserts a nil field map is sent as
// {} rather than JSON null, which the server's insert schema would reject.
func TestAddComponent_NilFieldsBecomeAnEmptyObject(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"component":{"id":"c-1","kind":"database"}}`)

	component, err := client.AddComponent("web", "database", "", "", nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if component == nil || component.Kind != "database" {
		t.Fatalf("unexpected component: %+v", component)
	}
	fields, ok := got.body["fields"].(map[string]interface{})
	if !ok {
		t.Fatalf("expected fields to be an object, got %v", got.body["fields"])
	}
	if len(fields) != 0 {
		t.Errorf("expected an empty fields object, got %v", fields)
	}
	if _, present := got.body["name"]; present {
		t.Errorf("expected the name to be omitted for a singleton kind, got %v", got.body["name"])
	}
}

// TestCreateRole_NilPermissionKeysBecomeAnEmptyArray asserts a nil key slice is sent
// as [] rather than JSON null.
func TestCreateRole_NilPermissionKeysBecomeAnEmptyArray(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"role":{"id":"r-1","name":"auditor"}}`)

	role, err := client.CreateRole("auditor", nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if role == nil || role.Name != "auditor" {
		t.Fatalf("unexpected role: %+v", role)
	}
	keys, ok := got.body["permission_keys"].([]interface{})
	if !ok {
		t.Fatalf("expected permission_keys to be an array, got %v", got.body["permission_keys"])
	}
	if len(keys) != 0 {
		t.Errorf("expected an empty permission_keys array, got %v", keys)
	}
}

// TestEnvScopedReads_PassTheEnvSelector covers the `?env=` branch of every
// environment-scoped project read, and asserts the selector is query-escaped.
func TestEnvScopedReads_PassTheEnvSelector(t *testing.T) {
	tests := []struct {
		name     string
		wantPath string
		respond  string
		call     func(*Client, string) error
	}{
		{
			name: "drift", wantPath: "/api/cli/projects/web/drift", respond: `{"evaluated":true,"in_sync":true}`,
			call: func(c *Client, env string) error { _, err := c.GetProjectDrift("web", env); return err },
		},
		{
			name: "cost", wantPath: "/api/cli/projects/web/cost", respond: `{"priced":false}`,
			call: func(c *Client, env string) error { _, err := c.GetEnvironmentCost("web", env); return err },
		},
		{
			name: "addons", wantPath: "/api/cli/projects/web/addons", respond: `{"environment":"prod eu","addons":[]}`,
			call: func(c *Client, env string) error { _, err := c.GetProjectAddons("web", env); return err },
		},
		{
			name: "byo charts", wantPath: "/api/cli/projects/web/byo-charts", respond: `{"environment":"prod eu","charts":[]}`,
			call: func(c *Client, env string) error { _, err := c.GetProjectByoCharts("web", env); return err },
		},
		{
			name: "byo iac", wantPath: "/api/cli/projects/web/byo-iac", respond: `{"source":null}`,
			call: func(c *Client, env string) error { _, err := c.GetProjectIacSource("web", env); return err },
		},
		{
			name: "promotions", wantPath: "/api/cli/projects/web/promotions", respond: `{"promotions":[]}`,
			call: func(c *Client, env string) error { _, err := c.GetProjectPromotions("web", env); return err },
		},
		{
			name: "staged", wantPath: "/api/cli/projects/web/staged", respond: `{"environment":"prod eu","changes":[]}`,
			call: func(c *Client, env string) error { _, err := c.GetProjectStagedChanges("web", env); return err },
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, tt.respond)

			if err := tt.call(client, "prod eu"); err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got.path != tt.wantPath {
				t.Errorf("expected path %s, got %s", tt.wantPath, got.path)
			}
			if got.query != "env=prod+eu" {
				t.Errorf("expected an escaped env selector, got %q", got.query)
			}
		})
	}
}

// TestEnvScopedReads_OmitTheSelectorWhenEmpty asserts an empty env leaves the query
// string off entirely, so the server resolves the default environment.
func TestEnvScopedReads_OmitTheSelectorWhenEmpty(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"evaluated":false,"in_sync":false}`)

	posture, err := client.GetProjectDrift("web", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if posture.Evaluated {
		t.Error("expected an unevaluated drift posture")
	}
	if got.query != "" {
		t.Errorf("expected no query string, got %q", got.query)
	}
}

// TestListComponents_FiltersAreQueryEncoded covers the kind/env filter branches of
// the component listing.
func TestListComponents_FiltersAreQueryEncoded(t *testing.T) {
	tests := []struct {
		name      string
		kind      string
		env       string
		wantQuery string
	}{
		{name: "no filters", wantQuery: ""},
		{name: "kind only", kind: "database", wantQuery: "kind=database"},
		{name: "env only", env: "prod eu", wantQuery: "env=prod+eu"},
		{name: "both", kind: "database", env: "staging", wantQuery: "env=staging&kind=database"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"components":[]}`)

			if _, err := client.ListComponents("web", tt.kind, tt.env); err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got.query != tt.wantQuery {
				t.Errorf("expected query %q, got %q", tt.wantQuery, got.query)
			}
		})
	}
}

// TestGetJobs_PaginationQuery covers the status/limit/offset branches of the job
// listing, including the "leave it to the server" defaults.
func TestGetJobs_PaginationQuery(t *testing.T) {
	tests := []struct {
		name      string
		status    string
		limit     int
		offset    int
		wantQuery string
	}{
		{name: "no filters", wantQuery: ""},
		{name: "status only", status: "QUEUED", wantQuery: "status=QUEUED"},
		{name: "limit only", limit: 50, wantQuery: "limit=50"},
		{name: "limit and offset", limit: 50, offset: 100, wantQuery: "limit=50&offset=100"},
		{name: "everything", status: "FAILED", limit: 10, offset: 20, wantQuery: "limit=10&offset=20&status=FAILED"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"jobs":[],"total":0,"limit":20,"offset":0}`)

			page, err := client.GetJobs(tt.status, tt.limit, tt.offset)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if page.Limit != 20 {
				t.Errorf("expected the server's page size, got %d", page.Limit)
			}
			if got.query != tt.wantQuery {
				t.Errorf("expected query %q, got %q", tt.wantQuery, got.query)
			}
		})
	}
}

// TestGetJobsAttention_Query: the attention list always asks for attention=true, with a status only
// when one is given, and decodes each job's reason.
func TestGetJobsAttention_Query(t *testing.T) {
	tests := []struct {
		name      string
		status    string
		wantQuery string
	}{
		{name: "every status", wantQuery: "attention=true"},
		{name: "drift found", status: "drift", wantQuery: "attention=true&status=drift"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"jobs":[{"id":"j1","status":"FAILED","attention":"failed"}],"total":1,"limit":1,"offset":0}`)
			page, err := client.GetJobsAttention(tt.status)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got.query != tt.wantQuery {
				t.Errorf("expected query %q, got %q", tt.wantQuery, got.query)
			}
			if len(page.Jobs) != 1 || page.Jobs[0].Attention != "failed" {
				t.Errorf("expected one job whose attention is failed, got %+v", page.Jobs)
			}
		})
	}
}

// TestListActivity_LimitQuery covers the optional activity page-size branch.
func TestListActivity_LimitQuery(t *testing.T) {
	tests := []struct {
		name      string
		limit     int
		wantQuery string
	}{
		{name: "server default", limit: 0, wantQuery: ""},
		{name: "negative is a server default", limit: -5, wantQuery: ""},
		{name: "explicit", limit: 42, wantQuery: "limit=42"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var got capture
			client := newCapturingClient(t, &got, `{"activity":[]}`)

			if _, err := client.ListActivity(tt.limit); err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got.query != tt.wantQuery {
				t.Errorf("expected query %q, got %q", tt.wantQuery, got.query)
			}
		})
	}
}

// TestCreateProject_PlacementAndMatrixTravel pins the two fields the CLI never sent even though the
// create front door has always accepted them. Their absence was a COST bug, not a missing feature:
// with no matrix every environment comes out `dedicated`, which is a cluster each.
func TestCreateProject_PlacementAndMatrixTravel(t *testing.T) {
	var got map[string]interface{}
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(map[string]any{"project": minimalProjectJSON()})
	}))
	if _, err := client.CreateProject(CreateProjectParams{
		ProjectName: "shop",
		Region:      "eu-west-1",
		Placement:   "dedicated",
		Environments: []EnvironmentSpec{
			{Name: "prod", Stage: "production", PlacementMode: "dedicated", IsDefault: true},
			{Name: "dev", Stage: "development", PlacementMode: "namespace", Namespace: "boutique-dev"},
		},
	}); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if got["placement_mode"] != "dedicated" {
		t.Errorf("placement_mode missing: %+v", got)
	}
	envs, ok := got["environments"].([]interface{})
	if !ok || len(envs) != 2 {
		t.Fatalf("environments missing or wrong length: %+v", got["environments"])
	}
	first, _ := envs[0].(map[string]interface{})
	if first["name"] != "prod" || first["placement_mode"] != "dedicated" || first["is_default"] != true {
		t.Errorf("first spec malformed: %+v", first)
	}
	second, _ := envs[1].(map[string]interface{})
	if second["namespace"] != "boutique-dev" {
		t.Errorf("namespace dropped: %+v", second)
	}
	// omitempty must keep the optional fields OUT when unset, so the server's own defaults apply
	// rather than an empty string failing its enum.
	if _, present := second["lifecycle"]; present {
		t.Errorf("unset lifecycle must be omitted, got %+v", second)
	}
	if _, present := first["namespace"]; present {
		t.Errorf("unset namespace must be omitted, got %+v", first)
	}
}

// And omitting both must leave the payload byte-identical to before, so an existing script keeps the
// legacy Production+Preview shape.
func TestCreateProject_OmitsPlacementWhenUnset(t *testing.T) {
	var got map[string]interface{}
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(map[string]any{"project": minimalProjectJSON()})
	}))
	if _, err := client.CreateProject(CreateProjectParams{ProjectName: "shop", Region: "eu-west-1"}); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	for _, k := range []string{"placement_mode", "environments"} {
		if _, present := got[k]; present {
			t.Errorf("%q must be absent when unset, got %+v", k, got)
		}
	}
}

// TestCreateProject_NodeShapeTravels pins `project create --instance-type / --node-size` (#5266):
// each half reaches the body under the contract's key, and an unset shape sends neither key, so the
// server writes no cluster row and the template default applies.
func TestCreateProject_NodeShapeTravels(t *testing.T) {
	cases := []struct {
		name  string
		shape ProjectNodeShape
		want  map[string]any
	}{
		{"instance type", ProjectNodeShape{InstanceType: "t3.xlarge"}, map[string]any{"instance_type": "t3.xlarge"}},
		{"node size", ProjectNodeShape{NodeSize: &types.NodeSize{VCPU: 4, MemoryGB: 16}},
			map[string]any{"node_size": map[string]any{"vcpu": float64(4), "memory_gb": float64(16)}}},
		{"unset", ProjectNodeShape{}, map[string]any{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got map[string]interface{}
			client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				json.NewDecoder(r.Body).Decode(&got)
				w.WriteHeader(http.StatusCreated)
				json.NewEncoder(w).Encode(map[string]any{"project": minimalProjectJSON()})
			}))
			if _, err := client.CreateProject(CreateProjectParams{ProjectName: "shop", Region: "eu-west-1", NodeShape: tc.shape}); err != nil {
				t.Fatalf("CreateProject: %v", err)
			}
			for _, k := range []string{"instance_type", "node_size"} {
				want, wanted := tc.want[k]
				have, present := got[k]
				if wanted != present || (wanted && !reflect.DeepEqual(want, have)) {
					t.Errorf("%s = %#v (present %v), want %#v (present %v)", k, have, present, want, wanted)
				}
			}
		})
	}
}

// TestAddEnvironment_PlacementTravels covers the env-add side of the same gap.
func TestAddEnvironment_PlacementTravels(t *testing.T) {
	var got map[string]interface{}
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(map[string]any{"environment": map[string]any{
			"id": "e1", "name": "staging", "stage": "staging", "status": "DRAFT",
			"is_default": false, "region": nil,
		}})
	}))
	if _, err := client.AddEnvironment(AddEnvironmentParams{
		Project: "shop", Name: "staging", Stage: "staging",
		Placement: "vcluster", Fabric: "shared", Namespace: "boutique-staging", Lifecycle: "persistent",
	}); err != nil {
		t.Fatalf("AddEnvironment: %v", err)
	}
	for k, want := range map[string]string{
		"placement_mode": "vcluster",
		"fabric":         "shared",
		"namespace":      "boutique-staging",
		"lifecycle":      "persistent",
	} {
		if got[k] != want {
			t.Errorf("%s = %v, want %q (payload %+v)", k, got[k], want, got)
		}
	}
}

// minimalProjectJSON is the smallest project body the Project decoder accepts, for tests that care
// only about the REQUEST payload.
func minimalProjectJSON() map[string]any {
	return map[string]any{
		"id": "p1", "project_name": "shop", "slug": "shop", "region": "eu-west-1",
		"iac_version": "1.11.4", "cloud_identity_id": nil, "cloud_provider": "",
		"environment_stage": "development", "status": "DRAFT",
		"estimated_monthly_cost": nil,
		"created_at":             "2026-01-01T00:00:00.000Z",
		"updated_at":             "2026-01-01T00:00:00.000Z",
	}
}

// TestQueueJobFull_CascadeSendsTheFlagAndReturnsEveryJob pins #5249's wire: `cascade: true` is sent
// only when asked, and every job a cascade queued comes back in destroy order next to the owner's.
func TestQueueJobFull_CascadeSendsTheFlagAndReturnsEveryJob(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"job":{"id":"j-owner"},"cascade_jobs":[`+
		`{"job_id":"j-ns","environment_id":"e-ns","name":"dev-1"},`+
		`{"job_id":"j-owner","environment_id":"e-prod","name":"prod"}]}`)

	resp, err := client.QueueJobFull(QueueJobParams{JobType: "DESTROY", ConfigurationID: "p-1", Cascade: true})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.body["cascade"] != true {
		t.Errorf("cascade must be sent as true, got %v", got.body["cascade"])
	}
	if resp.Job == nil || resp.Job.ID != "j-owner" || len(resp.CascadeJobs) != 2 || resp.CascadeJobs[0].Name != "dev-1" {
		t.Fatalf("unexpected response: %+v", resp)
	}

	got = capture{} // the recorder decodes into the map it already holds; start the second call clean
	if _, err := client.QueueJobFull(QueueJobParams{JobType: "DESTROY", ConfigurationID: "p-1"}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if _, present := got.body["cascade"]; present {
		t.Errorf("a plain destroy must not send cascade, got %v", got.body["cascade"])
	}
}

// TestGetDestroyTree_AddressesTheEnvAndDecodesTheTree pins the read --cascade confirms against.
func TestGetDestroyTree_AddressesTheEnvAndDecodesTheTree(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"tree":[{"environment_id":"e1","name":"prod","placement_mode":"dedicated",`+
		`"status":"ACTIVE","owns_fabric":true,"waiting_on":[{"name":"dev-1","status":"FAILED"}]}]}`)
	tree, err := client.GetDestroyTree("boutique", "e1")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.path != "/api/cli/projects/boutique/destroy-tree" || got.query != "env=e1" {
		t.Errorf("unexpected request: %s?%s", got.path, got.query)
	}
	if len(tree) != 1 || !tree[0].OwnsFabric || tree[0].WaitingOn[0].Status != "FAILED" {
		t.Fatalf("unexpected tree: %+v", tree)
	}
}

func TestRerunJob_PostsToTheJobAndReadsTheNewID(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"id":"j2","rerun_of":"j1"}`)
	out, err := client.RerunJob("j1")
	if err != nil {
		t.Fatal(err)
	}
	if got.path != "/api/cli/jobs/j1/rerun" {
		t.Errorf("posted to %q", got.path)
	}
	if out.ID != "j2" || out.RerunOf != "j1" {
		t.Errorf("got %+v", out)
	}
}

// TestRerunJob_AFailedReRunIsReturned: a refusal (a deploy says plan again) comes back as the error.
func TestRerunJob_AFailedReRunIsReturned(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"plan again"}`))
	}))
	if out, err := client.RerunJob("d1"); err == nil || out != nil {
		t.Errorf("got %+v, %v", out, err)
	}
}

// TestGetJobsAttention_AFailedReadSaysWhatItWasReading: the error names the attention list.
func TestGetJobsAttention_AFailedReadSaysWhatItWasReading(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"attention must be true or false"}`))
	}))
	if _, err := client.GetJobsAttention(""); err == nil || !strings.Contains(err.Error(), "jobs that need attention") {
		t.Errorf("err = %v", err)
	}
}

// TestCreateProject_ShorthandTravels pins `project create --template / --from-scan /
// --idempotency-key`: the template and the scans reach the body under the keys POST
// /api/cli/projects reads, the key rides the Idempotency-Key header, and a create that sets none of
// them sends neither key nor header.
func TestCreateProject_ShorthandTravels(t *testing.T) {
	var got map[string]interface{}
	var key string
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = nil
		json.NewDecoder(r.Body).Decode(&got)
		key = r.Header.Get("Idempotency-Key")
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(map[string]any{"project": minimalProjectJSON(), "shorthand": map[string]any{
			"template": got["template"], "from_scans": got["from_scans"], "proposal_id": nil,
		}})
	}))
	if _, err := client.CreateProject(CreateProjectParams{ProjectName: "shop", Region: "eu-west-1",
		FromScans: []string{"a", "b"}, IdempotencyKey: "run-0001"}); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if scans, _ := got["from_scans"].([]interface{}); len(scans) != 2 || scans[0] != "a" {
		t.Errorf("from_scans = %v, want [a b]", got["from_scans"])
	}
	if key != "run-0001" {
		t.Errorf("Idempotency-Key = %q, want run-0001", key)
	}
	if _, err := client.CreateProject(CreateProjectParams{ProjectName: "shop", Region: "eu-west-1", Template: "standard"}); err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	if got["template"] != "standard" {
		t.Errorf("template = %v, want standard", got["template"])
	}
	if _, present := got["from_scans"]; present || key != "" {
		t.Errorf("unset scans and key must be absent, got body %+v and key %q", got, key)
	}
}

// TestCreateProject_OlderConsoleIsRefused replays what a console from before the shorthand answers:
// a project, no `shorthand`. It ignored the template or the scans and made a plain project, so the
// create is ErrConsoleTooOld, with the project it made returned beside the error. A changed echo
// (another template, another set of scans) is the same; the scans in another order are not.
func TestCreateProject_OlderConsoleIsRefused(t *testing.T) {
	var answer map[string]any
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(answer)
	}))
	recorded := map[string]any{"project": minimalProjectJSON()} // an older console's whole answer
	echo := func(template any, scans any) map[string]any {
		return map[string]any{"project": minimalProjectJSON(),
			"shorthand": map[string]any{"template": template, "from_scans": scans, "proposal_id": "p-1"}}
	}
	for name, tc := range map[string]struct {
		params CreateProjectParams
		answer map[string]any
		want   error
	}{
		"template, older console":   {CreateProjectParams{Template: "ai"}, recorded, ErrConsoleTooOld},
		"scans, older console":      {CreateProjectParams{FromScans: []string{"a"}}, recorded, ErrConsoleTooOld},
		"another template echoed":   {CreateProjectParams{Template: "ai"}, echo("standard", nil), ErrConsoleTooOld},
		"other scans echoed":        {CreateProjectParams{FromScans: []string{"a", "b"}}, echo(nil, []string{"a"}), ErrConsoleTooOld},
		"as many, but other scans":  {CreateProjectParams{FromScans: []string{"a", "c"}}, echo(nil, []string{"a", "b"}), ErrConsoleTooOld},
		"template not echoed":       {CreateProjectParams{Template: "ai"}, echo(nil, nil), ErrConsoleTooOld},
		"scans echoed in any order": {CreateProjectParams{FromScans: []string{"B", "a"}}, echo(nil, []string{"a", "b"}), nil},
		"plain create, older":       {CreateProjectParams{}, recorded, nil},
	} {
		answer = tc.answer
		tc.params.ProjectName, tc.params.Region = "shop", "eu-west-1"
		project, err := client.CreateProject(tc.params)
		if !errors.Is(err, tc.want) {
			t.Errorf("%s: err = %v, want %v", name, err, tc.want)
		}
		if project == nil {
			t.Errorf("%s: the project the console made must be returned", name)
		}
		if tc.want == nil && len(tc.params.FromScans) > 0 && (project.CreatedFrom == nil || *project.CreatedFrom.ProposalID != "p-1") {
			t.Errorf("%s: proposal id not carried: %+v", name, project.CreatedFrom)
		}
	}
}
