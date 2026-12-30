// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// `roles update` sends the WHOLE role (PUT /api/cli/roles/:id replaces name, description and key
// set), so the property these tests hold is that what the caller did not pass reaches the route
// unchanged — a rename must not empty the role, and a new key set must not drop its name or its
// description.

// updateTestRoles is the owner template plus one custom role with a description.
func updateTestRoles() []api.Role {
	return []api.Role{
		{ID: "ro1", Name: "owner", IsBuiltin: true, PermissionKeys: []string{"member:view", "project:deploy", "project:plan"}},
		{ID: "ro2", Name: "deployers", Description: "Ship to prod", PermissionKeys: []string{"project:deploy"}},
	}
}

func TestResolveRoleUpdate_RenameKeepsTheKeys(t *testing.T) {
	current := updateTestRoles()[1]
	got, err := resolveRoleUpdate(current, nil, "  release  ", nil, false)
	if err != nil {
		t.Fatalf("resolveRoleUpdate: %v", err)
	}
	want := roleUpdate{Name: "release", PermissionKeys: []string{"project:deploy"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

func TestResolveRoleUpdate_PermissionsReplaceTheSetAndKeepTheName(t *testing.T) {
	current := updateTestRoles()[1]
	got, err := resolveRoleUpdate(current, nil, "", []string{"project:plan", "member:view"}, true)
	if err != nil {
		t.Fatalf("resolveRoleUpdate: %v", err)
	}
	want := roleUpdate{Name: "deployers", PermissionKeys: []string{"project:plan", "member:view"}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

// TestResolveRoleUpdate_NothingToChangeRefusesByName: with neither flag and no form, the refusal
// names both flags rather than the package's generic "interactive input required".
func TestResolveRoleUpdate_NothingToChangeRefusesByName(t *testing.T) {
	withNoInput(t, true)
	_, err := resolveRoleUpdate(updateTestRoles()[1], nil, "", nil, false)
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInputRequired {
		t.Fatalf("err = %v, want an input-required refusal", err)
	}
	for _, token := range []string{"--rename", "--permission"} {
		if !strings.Contains(err.Error(), token) {
			t.Errorf("refusal does not name %s: %q", token, err.Error())
		}
	}
}

func TestFindCustomRole(t *testing.T) {
	roles := updateTestRoles()
	if r, err := findCustomRole(roles, "ro2"); err != nil || r.Name != "deployers" {
		t.Errorf("custom role: got %+v, %v", r, err)
	}
	_, err := findCustomRole(roles, "ro1")
	if err == nil || !strings.Contains(err.Error(), "owner is a built-in role and cannot be changed") {
		t.Errorf("built-in: err = %v, want the built-in refusal", err)
	}
	if _, err := findCustomRole(roles, "nope"); err == nil {
		t.Error("unknown id: want not-found, got nil")
	}
}

func TestRunRolesUpdate_SendsTheWholeRole(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	current := updateTestRoles()[1]
	change := roleUpdate{Name: "release", PermissionKeys: []string{"project:deploy", "project:plan"}}
	if err := runRolesUpdate(f, testPrinter(&buf, "table"), current, change, false); err != nil {
		t.Fatalf("runRolesUpdate: %v", err)
	}
	if f.updatedRoleID != "ro2" || f.updatedRoleN != "release" || f.updatedRoleDesc != "Ship to prod" {
		t.Errorf("sent id=%q name=%q description=%q", f.updatedRoleID, f.updatedRoleN, f.updatedRoleDesc)
	}
	if !reflect.DeepEqual(f.updatedRoleKeys, []string{"project:deploy", "project:plan"}) {
		t.Errorf("sent keys %v", f.updatedRoleKeys)
	}
	if !strings.Contains(buf.String(), "Updated role release (ro2) with 2 permission(s)") {
		t.Errorf("confirmation = %q", buf.String())
	}
}

func TestRunRolesUpdate_Propagating(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{grantRevokeState: api.GrantRevokePropagating}
	change := roleUpdate{Name: "release", PermissionKeys: []string{"project:deploy"}}
	if err := runRolesUpdate(f, testPrinter(&buf, "table"), updateTestRoles()[1], change, false); err != nil {
		t.Fatalf("runRolesUpdate: %v", err)
	}
	if !strings.Contains(buf.String(), "has not finished everywhere yet") {
		t.Errorf("expected the propagating sentence: %q", buf.String())
	}
}

func TestRunRolesUpdate_DryRunSendsNothing(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	change := roleUpdate{Name: "release", PermissionKeys: []string{"project:deploy"}}
	if err := runRolesUpdate(f, testPrinter(&buf, "table"), updateTestRoles()[1], change, true); err != nil {
		t.Fatalf("runRolesUpdate: %v", err)
	}
	if f.updatedRoleID != "" {
		t.Errorf("a dry run sent an update for %q", f.updatedRoleID)
	}
	if !strings.Contains(buf.String(), "Would update role deployers to release with 1 permission(s)") {
		t.Errorf("dry-run line = %q", buf.String())
	}
}

func TestRunRolesUpdate_Error(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{err: errBoom}
	if err := runRolesUpdate(f, testPrinter(&buf, "table"), updateTestRoles()[1], roleUpdate{Name: "x"}, false); err == nil {
		t.Error("expected the client error to propagate")
	}
}

// TestPromptRoleUpdate_StartsFromTheCurrentRole drives the form with a stub that accepts what it
// was shown: the answer is the current name and keys, so an unchanged form changes nothing.
func TestPromptRoleUpdate_StartsFromTheCurrentRole(t *testing.T) {
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	asked := 0
	runHuhForm = func(...*huh.Group) error { asked++; return nil }

	// A key the role carries that the catalog lacks is still offered, so it can be unticked.
	current := api.Role{ID: "ro2", Name: "deployers", PermissionKeys: []string{"legacy:key"}}
	got, err := promptRoleUpdate(current, []string{"project:deploy"})
	if err != nil {
		t.Fatalf("promptRoleUpdate: %v", err)
	}
	want := roleUpdate{Name: "deployers", PermissionKeys: []string{"legacy:key"}}
	if asked != 1 || !reflect.DeepEqual(got, want) {
		t.Errorf("asked %d time(s), got %+v, want %+v", asked, got, want)
	}

	runHuhForm = func(...*huh.Group) error { return errBoom }
	if _, err := promptRoleUpdate(current, nil); !errors.Is(err, errBoom) {
		t.Errorf("a dismissed form: err = %v, want errBoom", err)
	}
	if _, err := promptRoleUpdate(api.Role{Name: "empty"}, nil); err != errNoPermissionCatalog {
		t.Errorf("nothing to offer: err = %v, want errNoPermissionCatalog", err)
	}
}

// TestRolesUpdate_CommandRefusals drives the real cobra command against the fake control plane:
// a built-in named by id, nothing to change under --no-input, and a role list that cannot be read.
// None of them may send the update.
func TestRolesUpdate_CommandRefusals(t *testing.T) {
	cases := []struct {
		name string
		args []string
		fail string
		want string
	}{
		{"a built-in by id", []string{"roles", "update", orgFormOwnerID, "--rename", "x"}, "",
			"owner is a built-in role and cannot be changed"},
		{"nothing to change", []string{"roles", "update", "--name", "deployers"}, "", "--rename"},
		{"an unreadable role list", []string{"roles", "update", orgFormRoleID, "--rename", "x"},
			"/api/cli/roles", "failed to list roles"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, run := orgFormEnv(t, orgFormDefaultPayloads())
			if tc.fail != "" {
				s.fail(http.MethodGet, tc.fail)
			}
			code, out := run(append(append([]string{}, tc.args...), "--no-input")...)
			if code == 0 {
				t.Fatalf("exit code = 0, want a refusal\n       said: %q", strings.TrimSpace(out))
			}
			if !strings.Contains(out, tc.want) {
				t.Errorf("output does not say %q:\n       %q", tc.want, strings.TrimSpace(out))
			}
			if muts := s.mutations(); len(muts) > 0 {
				t.Errorf("the update was sent although it was refused: %v", muts)
			}
		})
	}
}

// TestRolesUpdate_DryRunThroughTheCommand: --dry-run reads the role and sends nothing, in both
// output formats.
func TestRolesUpdate_DryRunThroughTheCommand(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		t.Run(format, func(t *testing.T) {
			s := &govFamServer{}
			run := govFamEnv(t, s)
			code, stdout, stderr := govFamRun(t, run, "roles", "update", "--name", "deployers",
				"--permission", "project:plan", "--dry-run", "--output", format, "--no-input")
			if code != 0 {
				t.Fatalf("exit %d:\n%s", code, stderr)
			}
			if muts := s.mutations(); len(muts) != 0 {
				t.Errorf("a dry run sent %v", muts)
			}
			if !strings.Contains(stdout, "deployers") {
				t.Errorf("the dry run does not name the role:\n%s", stdout)
			}
		})
	}
}
