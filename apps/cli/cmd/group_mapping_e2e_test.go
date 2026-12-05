// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// The `alethia sso groups` commands driven end to end (#8658): the real cobra tree, the real
// client, a fake control plane answering the `/api/cli/group-mapping` routes. This holds what the
// unit tests beside it cannot see: each command's wiring from its flags and arguments to the request
// it sends, and that a dry run or a refusal sends no write.

// gmServer is the fake control plane: what it answers, what it was sent, and which routes fail.
type gmServer struct {
	mu       sync.Mutex
	requests []string
	failing  map[string]int
	code     string
}

// failWith makes "METHOD path" answer status (with code, when set).
func (s *gmServer) failWith(method, path string, status int, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failing == nil {
		s.failing = map[string]int{}
	}
	s.failing[method+" "+path] = status
	s.code = code
}

// writes are the requests that change something.
func (s *gmServer) writes() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, r := range s.requests {
		if !strings.HasPrefix(r, "GET ") {
			out = append(out, r)
		}
	}
	return out
}

// gmMapping is one mapping on the wire.
func gmMapping(id, kind string) map[string]any {
	m := map[string]any{
		"id": id, "source_kind": "claim", "source_id": "g1", "source_name": "Engineering", "claim_value": "eng-oid",
		"target_kind": kind, "team_id": nil, "team_name": nil, "role": nil, "people": 1, "created_at": "2026-01-01T00:00:00.000Z",
	}
	if kind == "team" {
		m["team_id"], m["team_name"] = "t1", "platform"
	} else {
		m["role"] = "admin"
	}
	return m
}

// gmEnv starts the fake control plane and returns a runner of `alethia …` against it.
func gmEnv(t *testing.T, withCredentials bool) (*gmServer, func(args ...string) (int, string)) {
	t.Helper()
	credsPath := isolatedHome(t)
	if withCredentials {
		tok := makeToken(t, time.Now().Add(time.Hour))
		if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
			t.Fatalf("saveCredentials: %v", err)
		}
	}
	if err := types.SaveCliConfig(types.CliConfig{ActiveOrgID: "o1", ActiveOrgName: "Acme", ActiveOrgSlug: "acme"}); err != nil {
		t.Fatalf("SaveCliConfig: %v", err)
	}
	summary := map[string]any{"members": 2, "teams_added": 1, "teams_removed": 0, "roles_set": 1}
	settings := map[string]any{
		"entitled": true, "can_manage": true, "group_source": "sso_claim", "group_claim": "groups",
		"providers": []map[string]any{{"id": "p1", "provider_id": "okta", "type": "oidc"}},
	}
	claimGroup := map[string]any{
		"id": "g1", "sso_provider_id": "p1", "provider_id": "okta", "claim_value": "eng-oid",
		"label": "Engineering", "observed_members": 2, "created_at": "2026-01-01T00:00:00.000Z",
	}
	s := &gmServer{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		s.mu.Lock()
		s.requests = append(s.requests, key)
		status, failing := s.failing[key]
		code := s.code
		s.mu.Unlock()
		enc := json.NewEncoder(w)
		if failing {
			w.WriteHeader(status)
			_ = enc.Encode(map[string]any{"error": "refused by the console", "code": code})
			return
		}
		base := "/api/cli/group-mapping"
		switch key {
		case "GET " + base:
			_ = enc.Encode(map[string]any{"settings": settings})
		case "PUT " + base:
			_ = enc.Encode(map[string]any{"settings": settings, "saml_providers_updated": 1, "reconciled": summary})
		case "GET " + base + "/claim-groups":
			_ = enc.Encode(map[string]any{"claim_groups": []map[string]any{claimGroup}})
		case "POST " + base + "/claim-groups", "PATCH " + base + "/claim-groups/g1":
			_ = enc.Encode(map[string]any{"claim_group": claimGroup})
		case "DELETE " + base + "/claim-groups/g1":
			_ = enc.Encode(map[string]any{"deleted": true, "mappings_removed": 1})
		case "GET " + base + "/mappings":
			_ = enc.Encode(map[string]any{"mappings": []map[string]any{gmMapping("m1", "role"), gmMapping("m2", "team")}})
		case "POST " + base + "/mappings":
			_ = enc.Encode(map[string]any{"mapping": gmMapping("m1", "role"), "reconciled": summary})
		case "DELETE " + base + "/mappings/m1":
			_ = enc.Encode(map[string]any{"deleted": true, "undone": summary})
		case "POST " + base + "/team-links/preview":
			_ = enc.Encode(map[string]any{"preview": map[string]any{
				"team_id": "t1", "already_linked": false,
				"would_remove":  []map[string]any{{"user_id": "u9", "name": nil, "email": "ex@acme.test"}},
				"would_add":     []map[string]any{{"user_id": "u8", "name": "Ada", "email": "ada@acme.test"}},
				"group_members": 3,
			}})
		case "POST " + base + "/team-links":
			_ = enc.Encode(map[string]any{"mapping": gmMapping("m2", "team"), "removed": 1, "reconciled": summary})
		case "GET " + base + "/scim-groups":
			_ = enc.Encode(map[string]any{"scim_groups": []map[string]any{{"id": "s1", "display_name": "Contractors"}}})
		case "POST " + base + "/reconcile":
			_ = enc.Encode(map[string]any{"reconciled": summary})
		case "POST " + base + "/source-switch/preview":
			team := map[string]any{
				"mapping_id": "m2", "team_id": "t1", "team_name": "platform", "group": "Engineering", "source_kind": "claim",
				"would_remove": 2, "would_add": 0, "emptied": true,
			}
			_ = enc.Encode(map[string]any{"preview": map[string]any{
				"from": "sso_claim", "to": "scim",
				"stopping":         map[string]any{"teams": []map[string]any{team}, "roles": []map[string]any{}},
				"starting":         map[string]any{"teams": []map[string]any{}, "roles": []map[string]any{}},
				"people_taken_off": 2, "teams_losing_people": 1, "roles_restored": 0, "roles_set": 0,
			}})
		case "GET " + base + "/claim-missing":
			_ = enc.Encode(map[string]any{"claim_missing": map[string]any{"count": 2, "last_at": "2026-01-01T00:00:00.000Z", "days": 7}})
		case "GET " + base + "/claim-values":
			_ = enc.Encode(map[string]any{"claim_values": []map[string]any{{
				"sso_provider_id": "p1", "provider_id": "okta", "claim_value": "ops-oid",
				"first_seen_at": "2026-01-01T00:00:00.000Z", "last_seen_at": "2026-01-02T00:00:00.000Z", "mapped": false,
			}}})
		case "GET /api/cli/orgs/o1/teams":
			_ = enc.Encode(map[string]any{"teams": []map[string]any{{"id": "t1", "name": "platform", "member_count": 1}}})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = enc.Encode(map[string]any{"error": "no route " + key})
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")

	prevExit := exitFunc
	exitFunc = func(code int) { panic(hygCliConfirmExit{code: code}) }
	t.Cleanup(func() {
		exitFunc = prevExit
		hygCliConfirmResetFlags()
	})
	return s, func(args ...string) (code int, out string) {
		read := orgFormCapture(t, &os.Stdout)
		readErr := orgFormCapture(t, &os.Stderr)
		defer func() {
			out = read() + readErr()
			hygCliConfirmResetFlags()
			if r := recover(); r != nil {
				e, ok := r.(hygCliConfirmExit)
				if !ok {
					panic(r)
				}
				code = e.code
			}
		}()
		hygCliConfirmResetFlags()
		applyCommandMeta()
		execRootArgs(append(args, "--no-input"))
		if err := rootCmd.Execute(); err != nil {
			return 1, ""
		}
		return 0, ""
	}
}

// gmEveryCommand is one invocation of each group-mapping command, every value given by a flag.
var gmEveryCommand = []struct {
	args  []string
	write string
}{
	{[]string{"sso", "groups", "settings"}, ""},
	{[]string{"sso", "groups", "set-source", "scim", "--claim", "groups", "--yes"}, "PUT /api/cli/group-mapping"},
	{[]string{"sso", "groups", "seen"}, ""},
	{[]string{"sso", "groups", "list"}, ""},
	{[]string{"sso", "groups", "create", "eng-oid", "--provider", "okta", "--label", "Engineering"}, "POST /api/cli/group-mapping/claim-groups"},
	{[]string{"sso", "groups", "rename", "--group", "Engineering", "--label", "Platform"}, "PATCH /api/cli/group-mapping/claim-groups/g1"},
	{[]string{"sso", "groups", "rename", "g1", "--label", "Platform"}, "PATCH /api/cli/group-mapping/claim-groups/g1"},
	{[]string{"sso", "groups", "delete", "--group", "eng-oid", "--yes"}, "DELETE /api/cli/group-mapping/claim-groups/g1"},
	{[]string{"sso", "groups", "scim-groups"}, ""},
	{[]string{"sso", "groups", "reconcile"}, "POST /api/cli/group-mapping/reconcile"},
	{[]string{"sso", "groups", "mappings", "list"}, ""},
	{[]string{"sso", "groups", "mappings", "add-role", "--scim-group", "Contractors", "--role", "admin"}, "POST /api/cli/group-mapping/mappings"},
	{[]string{"sso", "groups", "mappings", "link-team", "--team", "platform", "--group", "Engineering", "--yes"}, "POST /api/cli/group-mapping/team-links"},
	{[]string{"sso", "groups", "mappings", "delete", "m1", "--yes"}, "DELETE /api/cli/group-mapping/mappings/m1"},
}

func TestGroupMappingE2E_EveryCommandSendsItsRequest(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		for _, tc := range gmEveryCommand {
			t.Run(format+" "+strings.Join(tc.args[2:], " "), func(t *testing.T) {
				s, run := gmEnv(t, true)
				code, out := run(append(append([]string{}, tc.args...), "--output", format)...)
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				writes := s.writes()
				if tc.write == "" && len(writes) > 0 {
					t.Errorf("a read sent %v", writes)
				}
				if tc.write != "" && (len(writes) == 0 || writes[len(writes)-1] != tc.write) {
					t.Errorf("sent %v, want it to end with %s", writes, tc.write)
				}
			})
		}
	}
}

func TestGroupMappingE2E_ADryRunWritesNothing(t *testing.T) {
	for _, tc := range gmEveryCommand {
		if tc.write == "" {
			continue
		}
		t.Run(strings.Join(tc.args[2:], " "), func(t *testing.T) {
			s, run := gmEnv(t, true)
			code, out := run(append(append([]string{}, tc.args...), "--dry-run", "--output", "json")...)
			if code != 0 {
				t.Fatalf("exit %d: %s", code, out)
			}
			for _, w := range s.writes() {
				if !strings.HasSuffix(w, "/preview") {
					t.Errorf("a dry run sent %s", w)
				}
			}
		})
	}
}

func TestGroupMappingE2E_ARefusalFailsTheCommand(t *testing.T) {
	for _, tc := range gmEveryCommand {
		t.Run(strings.Join(tc.args[2:], " "), func(t *testing.T) {
			s, run := gmEnv(t, true)
			method, path := "GET", "/api/cli/group-mapping"
			switch {
			case tc.write != "":
				parts := strings.SplitN(tc.write, " ", 2)
				method, path = parts[0], parts[1]
			case strings.Contains(strings.Join(tc.args, " "), "mappings list"):
				path += "/mappings"
			case tc.args[2] == "list":
				path += "/claim-groups"
			case tc.args[2] == "scim-groups":
				path += "/scim-groups"
			case tc.args[2] == "seen":
				path += "/claim-values"
			}
			s.failWith(method, path, http.StatusForbidden, signInPolicyCode)
			code, out := run(tc.args...)
			if code == 0 {
				t.Fatalf("a refused request exited 0: %s", out)
			}
			if !strings.Contains(out, "alethia login") {
				t.Errorf("a sign-in-policy refusal should send the person to `alethia login`, said %q", out)
			}
		})
	}
}

func TestGroupMappingE2E_NoCredentialsFailsEveryCommand(t *testing.T) {
	for _, tc := range gmEveryCommand {
		t.Run(strings.Join(tc.args[2:], " "), func(t *testing.T) {
			s, run := gmEnv(t, false)
			if code, _ := run(tc.args...); code == 0 {
				t.Error("a command with no credentials exited 0")
			}
			if w := s.writes(); len(w) > 0 {
				t.Errorf("sent %v without credentials", w)
			}
		})
	}
}

func TestGroupMappingE2E_SetSourceThatEmptiesATeamNeedsYes(t *testing.T) {
	s, run := gmEnv(t, true)
	code, out := run("sso", "groups", "set-source", "scim", "--claim", "groups")
	if code == 0 {
		t.Fatalf("a switch that takes people off a team ran without --yes: %s", out)
	}
	if !strings.Contains(out, "--yes") {
		t.Errorf("the refusal should name --yes, said %q", out)
	}
	for _, w := range s.writes() {
		if !strings.HasSuffix(w, "/preview") {
			t.Errorf("a refused switch sent %s", w)
		}
	}
}

func TestGroupMappingE2E_LinkTeamNeedsAnOrganization(t *testing.T) {
	_, run := gmEnv(t, true)
	if err := types.SaveCliConfig(types.CliConfig{}); err != nil {
		t.Fatal(err)
	}
	if code, _ := run("sso", "groups", "mappings", "link-team", "--team", "platform", "--group", "Engineering", "--yes"); code == 0 {
		t.Error("link-team with no active organization exited 0")
	}
}

// ── the arms a terminal or a failing call reaches ───────────────────────────────────────────────

func TestGroupMapping_FailedCallsAndEmptyAnswers(t *testing.T) {
	gmNoTTY(t)
	p, _ := gmPrinter()
	failing := gmClient()
	failing.err = errBoom
	empty := &fakeClient{}

	checks := map[string]func(c *fakeClient) error{
		"settings": func(c *fakeClient) error {
			_, out, _ := newTestPrinter("json", Mode{})
			return runGroupMappingSettings(c, out, "json")
		},
		"set-source": func(c *fakeClient) error { return runGroupMappingSetSource(c, p, "scim", "", false, false) },
		"set-source save": func(c *fakeClient) error {
			return runGroupMappingSetSource(c, p, "scim", "groups", false, false)
		},
		"create": func(c *fakeClient) error {
			return runClaimGroupCreate(c, p, claimGroupDraft{Value: "v", Provider: "okta", Label: "l"}, false)
		},
		"rename":    func(c *fakeClient) error { return runClaimGroupRename(c, p, "g1", "", "x", false) },
		"delete":    func(c *fakeClient) error { return runClaimGroupDelete(c, p, orgRef{ID: "g1"}) },
		"reconcile": func(c *fakeClient) error { return runGroupMappingReconcile(c, p, false) },
		"add-role":  func(c *fakeClient) error { return runGroupMappingAddRole(c, p, "Engineering", "", "admin", false) },
		"add-role scim": func(c *fakeClient) error {
			return runGroupMappingAddRole(c, p, "", "Contractors", "admin", false)
		},
		"link-team": func(c *fakeClient) error {
			return runGroupMappingLinkTeam(c, p, "o1", "platform", "Engineering", "", true, false)
		},
		"unmap": func(c *fakeClient) error { return runGroupMappingUnmap(c, p, orgRef{ID: "m1"}) },
	}
	for name, check := range checks {
		if err := check(failing); err == nil {
			t.Errorf("%s: a failing control plane still succeeded", name)
		}
	}
	// A control plane that answers with no record is refused rather than printed as a success.
	for _, name := range []string{"settings", "set-source", "create"} {
		if err := checks[name](empty); err == nil {
			t.Errorf("%s: an empty answer was taken as a success", name)
		}
	}
}

// gmNilClient answers every write with no record, as a broken control plane would.
type gmNilClient struct{ fakeClient }

func (gmNilClient) UpdateGroupMappingSettings(string, string) (*api.GroupMappingSettingsUpdated, error) {
	return nil, nil
}
func (gmNilClient) CreateClaimGroup(string, string, string) (*api.ClaimGroup, error) { return nil, nil }
func (gmNilClient) RenameClaimGroup(string, string) (*api.ClaimGroup, error)         { return nil, nil }
func (gmNilClient) ReconcileGroupMappings() (*api.GroupMappingReconcile, error)      { return nil, nil }
func (gmNilClient) CreateRoleMapping(api.GroupMappingSource, string) (*api.GroupMappingCreated, error) {
	return nil, nil
}
func (gmNilClient) LinkTeamToGroup(string, api.GroupMappingSource, []string) (*api.TeamLinkResult, error) {
	return nil, nil
}
func (gmNilClient) PreviewTeamLink(string, api.GroupMappingSource) (*api.TeamLinkPreview, error) {
	return nil, nil
}

func TestGroupMapping_NoRecordIsRefused(t *testing.T) {
	gmNoTTY(t)
	p, _ := gmPrinter()
	c := &gmNilClient{fakeClient: *gmClient()}
	c.gmPreview = &api.TeamLinkPreview{TeamID: "t1"}
	for name, err := range map[string]error{
		"set-source": runGroupMappingSetSource(c, p, "scim", "groups", false, false),
		"create":     runClaimGroupCreate(c, p, claimGroupDraft{Value: "v", Provider: "okta", Label: "l"}, false),
		"rename":     runClaimGroupRename(c, p, "g1", "", "x", false),
		"reconcile":  runGroupMappingReconcile(c, p, false),
		"add-role":   runGroupMappingAddRole(c, p, "Engineering", "", "admin", false),
		"preview":    runGroupMappingLinkTeam(c, p, "o1", "platform", "Engineering", "", true, false),
	} {
		if err == nil {
			t.Errorf("%s: no record was taken as a success", name)
		}
	}
}

func TestGroupMapping_TerminalForms(t *testing.T) {
	forms := gmForms(t)
	p, _ := gmPrinter()

	c := gmClient()
	if err := runClaimGroupRename(c, p, "g1", "", "", false); err != nil {
		t.Fatal(err)
	}
	if *forms != 1 {
		t.Errorf("rename with no label asked %d forms, want 1", *forms)
	}

	// A source that reads no claim asks once; a failed form is passed through.
	c = gmClient()
	c.gmSettings.GroupSource = "scim"
	*forms = 0
	if err := runGroupMappingSetSource(c, p, "", "", false, false); err != nil || *forms != 1 {
		t.Errorf("err = %v, forms = %d", err, *forms)
	}
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return errBoom }
	for name, err := range map[string]error{
		"set-source": runGroupMappingSetSource(gmClient(), p, "", "", false, false),
		"create":     runClaimGroupCreate(gmClient(), p, claimGroupDraft{Provider: "okta"}, false),
		"rename":     runClaimGroupRename(gmClient(), p, "g1", "", "", false),
		"add-role":   runGroupMappingAddRole(gmClient(), p, "Engineering", "", "", false),
		"pick group": runGroupMappingAddRole(gmClient(), p, "", "", "admin", false),
	} {
		if !errors.Is(err, errBoom) {
			t.Errorf("%s: a failed form: err = %v, want it passed through", name, err)
		}
	}
	// The second form of set-source fails too.
	calls := 0
	runHuhForm = func(...*huh.Group) error {
		calls++
		if calls == 2 {
			return errBoom
		}
		return nil
	}
	if err := runGroupMappingSetSource(gmClient(), p, "", "", false, false); !errors.Is(err, errBoom) {
		t.Errorf("the claim form failed: err = %v", err)
	}
	runHuhForm = prev

	// The pick over both kinds of group: a SCIM group is picked by its place in the list.
	c = gmClient()
	c.gmClaimGroups = nil
	if pick, err := resolveMappingSource(c, gmCmdAddRole, "", ""); err != nil || pick.Source.ScimGroupID != "s1" {
		t.Errorf("pick = %+v, %v", pick, err)
	}
	if groupFlagFor(groupPick{Source: api.GroupMappingSource{ScimGroupID: "s1"}, Name: "Contractors"}) != "--scim-group Contractors" {
		t.Error("a SCIM group is named again with --scim-group")
	}
	c.gmScimGroups = nil
	if _, err := resolveMappingSource(c, gmCmdAddRole, "", ""); err == nil {
		t.Error("no groups at all is refused")
	}
	c = gmClient()
	c.err = errBoom
	if _, err := resolveMappingSource(c, gmCmdAddRole, "", ""); !errors.Is(err, errBoom) {
		t.Errorf("claim list failed: %v", err)
	}
	if _, err := resolveMappingSource(c, gmCmdAddRole, "", "x"); !errors.Is(err, errBoom) {
		t.Errorf("SCIM list failed: %v", err)
	}
	if _, err := scimGroupChoices(c)(); !errors.Is(err, errBoom) {
		t.Errorf("SCIM choices failed: %v", err)
	}
	if _, err := mappingChoices(c)(); !errors.Is(err, errBoom) {
		t.Errorf("mapping choices failed: %v", err)
	}
	if _, err := claimGroupChoices(c)(); !errors.Is(err, errBoom) {
		t.Errorf("claim choices failed: %v", err)
	}
}

func TestGroupMapping_TerminalPickFailures(t *testing.T) {
	gmForms(t)
	p, _ := gmPrinter()
	c := gmClient()
	c.gmScimGroups = []api.GroupMappingScimGroup{}
	c.err = nil
	failing := gmClient()
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return errBoom }
	// The SCIM list fails after the claim list answered.
	scimFails := &gmScimFailClient{fakeClient: *failing}
	if _, err := resolveMappingSource(scimFails, gmCmdAddRole, "", ""); !errors.Is(err, errBoom) {
		t.Errorf("err = %v", err)
	}
	if err := runGroupMappingLinkTeam(scimFails, p, "o1", "platform", "", "Contractors", true, false); !errors.Is(err, errBoom) {
		t.Errorf("link-team over a failing SCIM list: %v", err)
	}
	failing.err = errBoom
	if err := runGroupMappingLinkTeam(failing, p, "o1", "platform", "Engineering", "", true, false); !errors.Is(err, errBoom) {
		t.Errorf("link-team over a failing team list: %v", err)
	}
	if err := runGroupMappingAddRole(c, p, "", "", "admin", false); !errors.Is(err, errBoom) {
		t.Errorf("a failed pick: %v", err)
	}
}

// gmScimFailClient answers the claim groups and fails the SCIM groups.
type gmScimFailClient struct{ fakeClient }

func (gmScimFailClient) ListGroupMappingScimGroups() ([]api.GroupMappingScimGroup, error) {
	return nil, errBoom
}

func TestGroupMapping_ListRowsAndChoices(t *testing.T) {
	c := gmClient()
	name := "platform"
	role := "member"
	c.gmMappings = []api.GroupMapping{
		{ID: "m1", SourceID: "s1", TargetKind: "team", TeamName: &name},
		{ID: "m2", SourceID: "g1", SourceName: &name, TargetKind: "role", Role: &role},
		{ID: "m3", SourceID: "g2", TargetKind: "team"},
		{ID: "m4", SourceID: "g3", TargetKind: "role"},
	}
	choices, err := mappingChoices(c)()
	if err != nil || len(choices) != 4 {
		t.Fatalf("choices = %v, %v", choices, err)
	}
	want := []string{"s1 · team platform", "platform · role member", "g2 · team —", "g3 · role —"}
	for i, choice := range choices {
		if !strings.Contains(strings.ReplaceAll(choice.Label, "  ", " "), strings.Split(want[i], " ")[0]) {
			t.Errorf("choice %d = %q, want it to start like %q", i, choice.Label, want[i])
		}
	}
	rows := groupMappingListView.Rows(c.gmMappings, "table")
	if rows[0][2] != "team platform" || rows[1][0] != "platform" {
		t.Errorf("rows = %v", rows)
	}
}

func TestGroupMapping_LinkTeamOnATerminalAsksBeforeRemoving(t *testing.T) {
	projTTY(t)
	prevConfirm := confirm
	t.Cleanup(func() { confirm = prevConfirm })
	confirm = func(string, string) bool { return false }
	c := gmClient()
	c.gmPreview = &api.TeamLinkPreview{TeamID: "t1", WouldRemove: []api.TeamLinkPerson{{UserID: "u9", Email: "ex@acme.test"}}}
	p, _ := gmPrinter()
	if err := runGroupMappingLinkTeam(c, p, "o1", "platform", "", "Contractors", false, false); err != nil {
		t.Fatal(err)
	}
	if c.gmLinked != nil {
		t.Error("a declined confirmation linked the team")
	}
}

// gmPreviewFailClient fails the link-team preview.
type gmPreviewFailClient struct{ fakeClient }

func (gmPreviewFailClient) PreviewTeamLink(string, api.GroupMappingSource) (*api.TeamLinkPreview, error) {
	return nil, errBoom
}

// gmNoLinkClient previews a link and then answers the link with no record.
type gmNoLinkClient struct{ fakeClient }

func (gmNoLinkClient) LinkTeamToGroup(string, api.GroupMappingSource, []string) (*api.TeamLinkResult, error) {
	return nil, nil
}

func TestGroupMapping_LinkTeamPreviewAndLinkFailures(t *testing.T) {
	gmNoTTY(t)
	p, _ := gmPrinter()
	if err := runGroupMappingLinkTeam(&gmPreviewFailClient{fakeClient: *gmClient()}, p, "o1", "platform", "Engineering", "", true, false); !errors.Is(err, errBoom) {
		t.Errorf("a failed preview: %v", err)
	}
	noLink := &gmNoLinkClient{fakeClient: *gmClient()}
	noLink.gmPreview = &api.TeamLinkPreview{TeamID: "t1"}
	if err := runGroupMappingLinkTeam(noLink, p, "o1", "platform", "Engineering", "", true, false); err == nil {
		t.Error("a link answered with no record was taken as a success")
	}
	if err := runClaimGroupRename(gmClient(), p, "", "Nope", "x", false); err == nil {
		t.Error("renaming a group that does not exist is refused")
	}
}
