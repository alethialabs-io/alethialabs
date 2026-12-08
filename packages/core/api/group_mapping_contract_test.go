// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The group-mapping fixtures (#8658), generated from apps/console/lib/validations/cli-group-mapping.ts,
// strict-decoded into the Go types the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_GroupMapping decodes each fixture into the type that reads it.
func TestContract_GroupMapping(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"group_mapping_settings.json", &struct {
			Settings GroupMappingSettings `json:"settings"`
		}{}},
		{"group_mapping_settings_updated.json", &GroupMappingSettingsUpdated{}},
		{"claim_groups.json", &struct {
			ClaimGroups []ClaimGroup `json:"claim_groups"`
		}{}},
		{"claim_group.json", &struct {
			ClaimGroup ClaimGroup `json:"claim_group"`
		}{}},
		{"claim_group_deleted.json", &ClaimGroupDeleted{}},
		{"group_mappings.json", &struct {
			Mappings []GroupMapping `json:"mappings"`
		}{}},
		{"group_mapping_created.json", &GroupMappingCreated{}},
		{"group_mapping_deleted.json", &GroupMappingDeleted{}},
		{"team_link_preview.json", &struct {
			Preview TeamLinkPreview `json:"preview"`
		}{}},
		{"team_link.json", &TeamLinkResult{}},
		{"group_mapping_scim_groups.json", &struct {
			ScimGroups []GroupMappingScimGroup `json:"scim_groups"`
		}{}},
		{"group_mapping_reconcile.json", &struct {
			Reconciled GroupMappingReconcile `json:"reconciled"`
		}{}},
		{"group_source_switch_preview.json", &struct {
			Preview GroupSourceSwitchPreview `json:"preview"`
		}{}},
		{"group_claim_missing.json", &struct {
			ClaimMissing GroupClaimMissing `json:"claim_missing"`
		}{}},
		{"claim_values_seen.json", &struct {
			ClaimValues []ClaimValueSeen `json:"claim_values"`
		}{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestGroupMapping_ClientCallsTheRoutes holds each client method to its route, method and body.
func TestGroupMapping_ClientCallsTheRoutes(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"GET /api/cli/group-mapping":                        "group_mapping_settings.json",
		"PUT /api/cli/group-mapping":                        "group_mapping_settings_updated.json",
		"GET /api/cli/group-mapping/claim-groups":           "claim_groups.json",
		"POST /api/cli/group-mapping/claim-groups":          "claim_group.json",
		"PATCH /api/cli/group-mapping/claim-groups/g1":      "claim_group.json",
		"DELETE /api/cli/group-mapping/claim-groups/g1":     "claim_group_deleted.json",
		"GET /api/cli/group-mapping/mappings":               "group_mappings.json",
		"POST /api/cli/group-mapping/mappings":              "group_mapping_created.json",
		"DELETE /api/cli/group-mapping/mappings/m1":         "group_mapping_deleted.json",
		"POST /api/cli/group-mapping/team-links/preview":    "team_link_preview.json",
		"POST /api/cli/group-mapping/team-links":            "team_link.json",
		"GET /api/cli/group-mapping/scim-groups":            "group_mapping_scim_groups.json",
		"POST /api/cli/group-mapping/reconcile":             "group_mapping_reconcile.json",
		"POST /api/cli/group-mapping/source-switch/preview": "group_source_switch_preview.json",
		"GET /api/cli/group-mapping/claim-missing":          "group_claim_missing.json",
		"GET /api/cli/group-mapping/claim-values":           "claim_values_seen.json",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, call{r.Method, r.URL.Path, string(b)})
		name, ok := fixture[r.Method+" "+r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		data, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Errorf("read %s: %v", name, err)
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	claim := GroupMappingSource{ClaimGroupID: "g1"}
	mustOK := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := c.GetGroupMappingSettings()
	mustOK(err)
	_, err = c.UpdateGroupMappingSettings("sso_claim", "groups")
	mustOK(err)
	_, err = c.ListClaimGroups()
	mustOK(err)
	_, err = c.CreateClaimGroup("p1", "eng", "Engineering")
	mustOK(err)
	_, err = c.RenameClaimGroup("g1", "Eng")
	mustOK(err)
	_, err = c.DeleteClaimGroup("g1")
	mustOK(err)
	_, err = c.ListGroupMappings()
	mustOK(err)
	_, err = c.CreateRoleMapping(claim, "admin")
	mustOK(err)
	_, err = c.DeleteGroupMapping("m1")
	mustOK(err)
	_, err = c.PreviewTeamLink("t1", claim)
	mustOK(err)
	_, err = c.LinkTeamToGroup("t1", GroupMappingSource{ScimGroupID: "s1"}, nil)
	mustOK(err)
	_, err = c.ListGroupMappingScimGroups()
	mustOK(err)
	_, err = c.ReconcileGroupMappings()
	mustOK(err)
	_, err = c.PreviewGroupSourceSwitch("scim")
	mustOK(err)
	_, err = c.GetGroupClaimMissing()
	mustOK(err)
	_, err = c.ListClaimValuesSeen()
	mustOK(err)

	bodies := map[string]map[string]any{}
	for _, g := range got {
		if g.body == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(g.body), &m); err != nil {
			t.Fatalf("%s %s sent a body that is not an object: %s", g.method, g.path, g.body)
		}
		bodies[g.method+" "+g.path] = m
	}
	if b := bodies["POST /api/cli/group-mapping/mappings"]; b["claim_group_id"] != "g1" || b["role"] != "admin" || b["scim_group_id"] != nil {
		t.Errorf("role mapping body = %v", b)
	}
	link := bodies["POST /api/cli/group-mapping/team-links"]
	if link["scim_group_id"] != "s1" || link["team_id"] != "t1" || link["claim_group_id"] != nil {
		t.Errorf("link body = %v", link)
	}
	if removals, ok := link["confirm_removals"].([]any); !ok || len(removals) != 0 {
		t.Errorf("a link with nobody to remove must send an empty confirm_removals, sent %v", link["confirm_removals"])
	}
	if b := bodies["PUT /api/cli/group-mapping"]; b["group_source"] != "sso_claim" || b["group_claim"] != "groups" {
		t.Errorf("settings body = %v", b)
	}
	if b := bodies["POST /api/cli/group-mapping/source-switch/preview"]; b["group_source"] != "scim" {
		t.Errorf("source-switch preview body = %v", b)
	}
	if len(got) != len(fixture) {
		t.Errorf("made %d calls, want %d", len(got), len(fixture))
	}
}

// TestGroupMapping_ClientReportsARefusal holds every client method to returning the control
// plane's refusal, wrapped with what it was doing, and no record.
func TestGroupMapping_ClientReportsARefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"refused","code":"sign_in_policy"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	src := GroupMappingSource{ClaimGroupID: "g1"}
	calls := map[string]func() error{
		"settings":  func() error { _, err := c.GetGroupMappingSettings(); return err },
		"set":       func() error { _, err := c.UpdateGroupMappingSettings("none", "groups"); return err },
		"list":      func() error { _, err := c.ListClaimGroups(); return err },
		"create":    func() error { _, err := c.CreateClaimGroup("p", "v", "l"); return err },
		"rename":    func() error { _, err := c.RenameClaimGroup("g1", "l"); return err },
		"delete":    func() error { _, err := c.DeleteClaimGroup("g1"); return err },
		"mappings":  func() error { _, err := c.ListGroupMappings(); return err },
		"add-role":  func() error { _, err := c.CreateRoleMapping(src, "admin"); return err },
		"unmap":     func() error { _, err := c.DeleteGroupMapping("m1"); return err },
		"preview":   func() error { _, err := c.PreviewTeamLink("t1", src); return err },
		"link":      func() error { _, err := c.LinkTeamToGroup("t1", src, []string{"u1"}); return err },
		"scim":      func() error { _, err := c.ListGroupMappingScimGroups(); return err },
		"reconcile": func() error { _, err := c.ReconcileGroupMappings(); return err },
		"switch":    func() error { _, err := c.PreviewGroupSourceSwitch("scim"); return err },
		"missing":   func() error { _, err := c.GetGroupClaimMissing(); return err },
		"seen":      func() error { _, err := c.ListClaimValuesSeen(); return err },
	}
	for name, call := range calls {
		var apiErr *APIError
		if err := call(); !errors.As(err, &apiErr) || apiErr.Code != "sign_in_policy" {
			t.Errorf("%s: err = %v, want the control plane's refusal", name, err)
		}
	}

	// A request that cannot be built, and a server that cannot be reached.
	bad := &Client{baseURL: "http://bad host", httpClient: srv.Client()}
	if err := bad.doDeleteResult(bad.groupMappingURL("/mappings/m1"), &struct{}{}); err == nil {
		t.Error("an unbuildable request succeeded")
	}
	srv.Close()
	if _, err := c.DeleteGroupMapping("m1"); err == nil {
		t.Error("an unreachable server succeeded")
	}
}
