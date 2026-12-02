// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia project update` (GIT-G12, #6887): the re-scan on push switch.

func TestProjectUpdate_RunSendsTheSwitch(t *testing.T) {
	for _, on := range []bool{true, false} {
		var buf bytes.Buffer
		f := &fakeClient{}
		if err := runProjectUpdate(f, testPrinter(&buf, "table"), "boutique", on, false); err != nil {
			t.Fatalf("runProjectUpdate(%v): %v", on, err)
		}
		if f.updatedSwitchProj != "boutique" || f.updatedRescan == nil || *f.updatedRescan != on {
			t.Errorf("call not recorded for %v: project=%q rescan=%v", on, f.updatedSwitchProj, f.updatedRescan)
		}
		want := "Re-scan on push is " + onOff(on) + " for boutique"
		if !strings.Contains(buf.String(), want) {
			t.Errorf("want %q in %q", want, buf.String())
		}
	}
}

func TestProjectUpdate_RunReportsWhatTheServerStored(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{switches: &api.ProjectSwitches{ProjectID: "p-9", RescanOnPush: false}}
	if err := runProjectUpdate(f, testPrinter(&buf, "json"), "boutique", true, false); err != nil {
		t.Fatalf("runProjectUpdate: %v", err)
	}
	var got struct {
		ID     string              `json:"id"`
		Action string              `json:"action"`
		Object api.ProjectSwitches `json:"object"`
	}
	if err := json.Unmarshal(buf.Bytes(), &got); err != nil {
		t.Fatalf("json: %v (%s)", err, buf.String())
	}
	if got.ID != "p-9" || got.Action != string(ResultUpdated) || got.Object.RescanOnPush {
		t.Errorf("unexpected result: %+v", got)
	}
}

func TestProjectUpdate_DryRunSendsNothing(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	if err := runProjectUpdate(f, testPrinter(&buf, "json"), "boutique", false, true); err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if f.updatedRescan != nil {
		t.Error("a dry run must not call the server")
	}
	if !strings.Contains(buf.String(), `"rescan_on_push": false`) || !strings.Contains(buf.String(), `"dry_run": true`) {
		t.Errorf("dry run should print the request: %s", buf.String())
	}
	buf.Reset()
	if err := runProjectUpdate(f, testPrinter(&buf, "table"), "boutique", true, true); err != nil {
		t.Fatalf("dry run table: %v", err)
	}
	if !strings.Contains(buf.String(), "Would turn re-scan on push on for boutique") {
		t.Errorf("table dry run: %s", buf.String())
	}
}

func TestProjectUpdate_RunPropagatesTheError(t *testing.T) {
	var buf bytes.Buffer
	if err := runProjectUpdate(&fakeClient{err: errBoom}, testPrinter(&buf, "table"), "boutique", true, false); err == nil {
		t.Error("expected the error propagated")
	}
}

func TestProjectUpdate_TheFlagWinsAndNothingIsAsked(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsTTY(t)
	ask := func() (bool, error) { t.Fatal("asked although the flag was given"); return false, nil }
	on, asked, err := resolveRescanOnPush(true, false, ask)
	if err != nil || on || asked {
		t.Errorf("resolveRescanOnPush(changed, false) = (%v, %v, %v)", on, asked, err)
	}
}

func TestProjectUpdate_HeadlessWithoutTheFlagRefusesNamingIt(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsHeadless(t)
	ask := func() (bool, error) { t.Fatal("a pipeline must not be asked"); return false, nil }
	_, _, err := resolveRescanOnPush(false, false, ask)
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInputRequired {
		t.Fatalf("want an input-required refusal, got %v", err)
	}
	if !strings.Contains(err.Error(), "--rescan-on-push") || !strings.Contains(err.Error(), "--rescan-on-push=false") {
		t.Errorf("the refusal must name the flag both ways: %v", err)
	}
}

func TestProjectUpdate_OnATerminalTheFormIsAsked(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsTTY(t)
	// The form is seeded on "Off"; one press up lands on "On", which only the widget can produce.
	scripts := authFormAnswer(t, tailFormsScript(authFormKey([]tea.KeyMsg{{Type: tea.KeyUp}}, tea.KeyEnter)...))
	on, asked, err := resolveRescanOnPush(false, false, promptRescanOnPush)
	if err != nil {
		t.Fatalf("resolveRescanOnPush: %v", err)
	}
	if !scripts[0].ran {
		t.Fatal("no form was opened")
	}
	if !on || !asked {
		t.Errorf("got on=%v asked=%v, want the widget's answer (on) and asked", on, asked)
	}
}

func TestProjectUpdate_AFailedFormIsReported(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsTTY(t)
	_, _, err := resolveRescanOnPush(false, false, func() (bool, error) { return false, errBoom })
	if !errors.Is(err, errBoom) {
		t.Errorf("want the form's error, got %v", err)
	}
}

func TestProjectUpdate_PromptRefusesWithoutATerminal(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsHeadless(t)
	authFormNoForm(t)
	if _, err := promptRescanOnPush(); err == nil {
		t.Error("the prompt must refuse when nothing can answer it")
	}
}

func TestProjectUpdate_FormGroupsAreBuiltWithoutATerminal(t *testing.T) {
	choice := rescanChoiceOff
	groups := projectUpdateFormGroups(&choice)
	if len(groups) != 1 {
		t.Fatalf("want one question group, got %d", len(groups))
	}
	form := huh.NewForm(groups...)
	form.Init()
	view := form.View()
	for _, want := range []string{"Re-scan on push", "On", "Off"} {
		if !strings.Contains(view, want) {
			t.Errorf("the question should show %q:\n%s", want, view)
		}
	}
}

func TestProjectUpdate_ProjectRef(t *testing.T) {
	newCmd := func(flag string) *cobra.Command {
		c := &cobra.Command{}
		c.Flags().String("project", flag, "")
		return c
	}
	noAsk := func() (string, error) { t.Fatal("asked although the project was named"); return "", nil }
	if got, err := projectUpdateRef(newCmd(""), []string{"boutique"}, noAsk); err != nil || got != "boutique" {
		t.Errorf("argument: (%q, %v)", got, err)
	}
	if got, err := projectUpdateRef(newCmd("shop"), nil, noAsk); err != nil || got != "shop" {
		t.Errorf("flag: (%q, %v)", got, err)
	}
	if _, err := projectUpdateRef(newCmd("shop"), []string{"boutique"}, noAsk); err == nil || !strings.Contains(err.Error(), "named twice") {
		t.Errorf("named twice should be refused: %v", err)
	}
	if got, err := projectUpdateRef(newCmd(""), nil, func() (string, error) { return "picked", nil }); err != nil || got != "picked" {
		t.Errorf("picker: (%q, %v)", got, err)
	}
	_, err := projectUpdateRef(newCmd(""), nil, func() (string, error) { return "", errNoInput })
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInputRequired {
		t.Errorf("no project and nothing to ask should be an input-required refusal: %v", err)
	}
}

func TestProjectUpdate_ReplayLine(t *testing.T) {
	if got := strings.Join(projectUpdateReplayArgs("boutique", true), " "); got != "alethia project update boutique --rescan-on-push" {
		t.Errorf("on: %q", got)
	}
	if got := strings.Join(projectUpdateReplayArgs("boutique", false), " "); got != "alethia project update boutique --rescan-on-push=false" {
		t.Errorf("off: %q", got)
	}
}
