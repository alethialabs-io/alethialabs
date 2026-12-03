// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// `alethia project update --manage-in git|ui` / `--cancel-switch` and `alethia project retry-sync`
// (#8485): where a project's design lives, and a retry of its last failed sync.

func strp(s string) *string { return &s }
func intp(n int) *int       { return &n }

func TestProjectUpdateOp_OneChangePerRun(t *testing.T) {
	cases := []struct {
		name     string
		rescan   bool
		manageIn string
		cancel   bool
		target   bool
		want     projectUpdateOp
		wantCode string
	}{
		{name: "nothing is the re-scan question", want: opRescan},
		{name: "re-scan", rescan: true, want: opRescan},
		{name: "git", manageIn: "git", want: opManageGit},
		{name: "git with a target", manageIn: "git", target: true, want: opManageGit},
		{name: "ui", manageIn: "ui", want: opManageUI},
		{name: "cancel", cancel: true, want: opCancelSwitch},
		{name: "two changes", rescan: true, cancel: true, wantCode: clierr.CodeInvalidUsage},
		{name: "manage-in and cancel", manageIn: "git", cancel: true, wantCode: clierr.CodeInvalidUsage},
		{name: "a target without git", manageIn: "ui", target: true, wantCode: clierr.CodeInvalidUsage},
		{name: "a target alone", target: true, wantCode: clierr.CodeInvalidUsage},
		{name: "an unknown mode", manageIn: "svn", wantCode: clierr.CodeInvalidFlag},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := projectUpdateOpOf(c.rescan, c.manageIn, c.cancel, c.target, false)
			if c.wantCode != "" {
				var ce *clierr.Error
				if !errors.As(err, &ce) || ce.Code != c.wantCode {
					t.Fatalf("want a %s refusal, got %v", c.wantCode, err)
				}
				return
			}
			if err != nil || got != c.want {
				t.Errorf("got (%v, %v), want %v", got, err, c.want)
			}
		})
	}
}

func TestResolveGitTarget_FlagsWinWithDefaults(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsHeadless(t)
	ask := func(gitTarget) (gitTarget, error) {
		t.Fatal("asked although --repo was given")
		return gitTarget{}, nil
	}
	got, asked, err := resolveGitTarget(gitTarget{Repo: "acme/shop"}, ask)
	if err != nil || asked {
		t.Fatalf("resolveGitTarget: asked=%v err=%v", asked, err)
	}
	if got != (gitTarget{Repo: "acme/shop", Branch: "main", Path: "alethia.yaml"}) {
		t.Errorf("defaults not applied: %+v", got)
	}
	got, _, _ = resolveGitTarget(gitTarget{Repo: "acme/shop", Branch: "design", Path: "infra/a.yaml"}, ask)
	if got.Branch != "design" || got.Path != "infra/a.yaml" {
		t.Errorf("explicit branch and path must win: %+v", got)
	}
}

func TestResolveGitTarget_HeadlessWithoutRepoRefusesNamingIt(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsHeadless(t)
	_, _, err := resolveGitTarget(gitTarget{}, func(gitTarget) (gitTarget, error) {
		t.Fatal("a pipeline must not be asked")
		return gitTarget{}, nil
	})
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInputRequired || !strings.Contains(err.Error(), "--repo") {
		t.Fatalf("want an input-required refusal naming --repo, got %v", err)
	}
}

func TestResolveGitTarget_OnATerminalAsksSeededWithTheDefaults(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsTTY(t)
	var seed gitTarget
	got, asked, err := resolveGitTarget(gitTarget{}, func(s gitTarget) (gitTarget, error) {
		seed = s
		return gitTarget{Repo: "acme/shop", Branch: s.Branch, Path: s.Path}, nil
	})
	if err != nil || !asked {
		t.Fatalf("resolveGitTarget: asked=%v err=%v", asked, err)
	}
	if seed.Branch != "main" || seed.Path != "alethia.yaml" || got.Repo != "acme/shop" {
		t.Errorf("seed %+v, got %+v", seed, got)
	}
	if _, _, err := resolveGitTarget(gitTarget{}, func(gitTarget) (gitTarget, error) { return gitTarget{Branch: "main", Path: "a.yaml"}, nil }); err == nil {
		t.Error("an answer without a repository must be refused")
	}
	if _, _, err := resolveGitTarget(gitTarget{}, func(gitTarget) (gitTarget, error) { return gitTarget{}, errBoom }); !errors.Is(err, errBoom) {
		t.Errorf("want the form's error, got %v", err)
	}
}

func TestPromptGitTarget_RefusesWithoutATerminal(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsHeadless(t)
	authFormNoForm(t)
	if _, err := promptGitTarget(gitTarget{}); err == nil {
		t.Error("the prompt must refuse when nothing can answer it")
	}
}

func TestProjectManageGitForm_IsBuiltWithoutATerminal(t *testing.T) {
	target := gitTarget{Branch: "main", Path: "alethia.yaml"}
	form := huh.NewForm(projectManageGitFormGroups(&target)...)
	form.Init()
	view := form.View()
	for _, want := range []string{"Repository", "Branch", "Path"} {
		if !strings.Contains(view, want) {
			t.Errorf("the form should ask %q:\n%s", want, view)
		}
	}
}

func TestRunProjectManagement_SwitchToGit(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{management: &api.ProjectManagement{
		ProjectID: "p-9", Mode: "ui", Repository: strp("acme/shop"), Branch: strp("main"), Path: strp("alethia.yaml"),
		Switch: &api.ProjectModeSwitch{Status: "opening_pull_request"},
	}}
	change := api.ManagementChange{Action: "switch_to_git", Repository: "acme/shop", Branch: "main", Path: "alethia.yaml"}
	if err := runProjectManagement(f, testPrinter(&buf, "table"), "boutique", change, false); err != nil {
		t.Fatalf("runProjectManagement: %v", err)
	}
	if f.managementProj != "boutique" || f.managementChange == nil || *f.managementChange != change {
		t.Errorf("call not recorded: %q %+v", f.managementProj, f.managementChange)
	}
	if !strings.Contains(buf.String(), "adding alethia.yaml to acme/shop@main") {
		t.Errorf("unexpected output: %s", buf.String())
	}
}

func TestRunProjectManagement_JSONCarriesTheState(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{management: &api.ProjectManagement{ProjectID: "p-9", Mode: "git", LastSync: &api.ProjectLastSync{Status: "synced", MergeSHA: "abc", PullRequestNumber: 3}}}
	if err := runProjectManagement(f, testPrinter(&buf, "json"), "boutique", api.ManagementChange{Action: "switch_to_ui"}, false); err != nil {
		t.Fatalf("runProjectManagement: %v", err)
	}
	var got struct {
		ID     string                `json:"id"`
		Object api.ProjectManagement `json:"object"`
	}
	if err := json.Unmarshal(buf.Bytes(), &got); err != nil {
		t.Fatalf("json: %v (%s)", err, buf.String())
	}
	if got.ID != "p-9" || got.Object.Mode != "git" || got.Object.LastSync == nil {
		t.Errorf("unexpected result: %+v", got)
	}
}

func TestManagementResultLine_SaysWhatACancelDid(t *testing.T) {
	cancel := api.ManagementChange{Action: "cancel_switch"}
	closed := &api.ProjectManagement{CancelledPullRequest: &api.CancelledPullRequest{Outcome: "closed", Number: intp(12)}}
	if got := managementResultLine("boutique", cancel, closed); !strings.Contains(got, "Closed pull request #12") {
		t.Errorf("closed: %q", got)
	}
	open := &api.ProjectManagement{CancelledPullRequest: &api.CancelledPullRequest{Outcome: "left_open", Number: intp(12)}}
	if got := managementResultLine("boutique", cancel, open); !strings.Contains(got, "close it on GitHub") {
		t.Errorf("left open: %q", got)
	}
	none := &api.ProjectManagement{CancelledPullRequest: &api.CancelledPullRequest{Outcome: "none"}}
	if got := managementResultLine("boutique", cancel, none); got != "Cancelled the switch to git of boutique." {
		t.Errorf("none: %q", got)
	}
	if got := managementResultLine("boutique", api.ManagementChange{Action: "switch_to_ui"}, &api.ProjectManagement{}); !strings.Contains(got, "managed in the console again") {
		t.Errorf("ui: %q", got)
	}
}

func TestRunProjectManagement_DryRunSendsNothing(t *testing.T) {
	for _, change := range []api.ManagementChange{
		{Action: "switch_to_git", Repository: "acme/shop", Branch: "main", Path: "alethia.yaml"},
		{Action: "switch_to_ui"},
		{Action: "cancel_switch"},
	} {
		var buf bytes.Buffer
		f := &fakeClient{}
		if err := runProjectManagement(f, testPrinter(&buf, "table"), "boutique", change, true); err != nil {
			t.Fatalf("dry run %s: %v", change.Action, err)
		}
		if f.managementChange != nil {
			t.Errorf("a dry run of %s must not call the server", change.Action)
		}
		if !strings.Contains(buf.String(), "Nothing was sent") {
			t.Errorf("dry run %s: %s", change.Action, buf.String())
		}
	}
	var buf bytes.Buffer
	if err := runProjectManagement(&fakeClient{}, testPrinter(&buf, "json"), "boutique", api.ManagementChange{Action: "cancel_switch"}, true); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), `"action": "cancel_switch"`) || !strings.Contains(buf.String(), `"dry_run": true`) {
		t.Errorf("json dry run should print the request: %s", buf.String())
	}
}

func TestRunProjectManagement_PropagatesTheError(t *testing.T) {
	var buf bytes.Buffer
	if err := runProjectManagement(&fakeClient{err: errBoom}, testPrinter(&buf, "table"), "boutique", api.ManagementChange{Action: "cancel_switch"}, false); !errors.Is(err, errBoom) {
		t.Errorf("want the error propagated, got %v", err)
	}
}

func TestRunProjectRetrySync_QueuesAndReportsTheJob(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	if err := runProjectRetrySync(context.Background(), f, testPrinter(&buf, "table"), "boutique", waitFlags{}, false); err != nil {
		t.Fatalf("runProjectRetrySync: %v", err)
	}
	if f.retriedProj != "boutique" {
		t.Errorf("call not recorded: %q", f.retriedProj)
	}
	if !strings.Contains(buf.String(), "Syncing merge abcdef0 (pull request #12) into boutique again: job job-1") {
		t.Errorf("unexpected output: %s", buf.String())
	}
}

func TestRunProjectRetrySync_AnAttemptAlreadyRunningIsUnchanged(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{syncRetry: &api.SyncRetry{JobID: "job-7", Created: false, MergeSHA: "abc", PullRequestNumber: 4}}
	if err := runProjectRetrySync(context.Background(), f, testPrinter(&buf, "json"), "boutique", waitFlags{}, false); err != nil {
		t.Fatalf("runProjectRetrySync: %v", err)
	}
	var got MutationResult
	if err := json.Unmarshal(buf.Bytes(), &got); err != nil {
		t.Fatalf("json: %v (%s)", err, buf.String())
	}
	if got.Action != ResultUnchanged || got.Job == nil || got.Job.ID != "job-7" || got.Job.Type != "DESIGN_FILE" {
		t.Errorf("unexpected result: %+v", got)
	}
	buf.Reset()
	if err := runProjectRetrySync(context.Background(), f, testPrinter(&buf, "table"), "boutique", waitFlags{}, false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "already running") {
		t.Errorf("table: %s", buf.String())
	}
}

func TestRunProjectRetrySync_WaitFollowsTheJob(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{job: &api.ProvisionJob{ID: "job-1", JobType: "DESIGN_FILE", Status: "SUCCESS"}}
	if err := runProjectRetrySync(context.Background(), f, testPrinter(&buf, "table"), "boutique", waitFlags{Wait: true}, false); err != nil {
		t.Fatalf("runProjectRetrySync --wait: %v", err)
	}
	failed := &fakeClient{job: &api.ProvisionJob{ID: "job-1", JobType: "DESIGN_FILE", Status: "FAILED"}}
	if err := runProjectRetrySync(context.Background(), failed, testPrinter(&buf, "table"), "boutique", waitFlags{Wait: true}, false); err == nil {
		t.Error("a failed sync job must fail the waited command")
	}
}

func TestRunProjectRetrySync_DryRunAndErrors(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	if err := runProjectRetrySync(context.Background(), f, testPrinter(&buf, "table"), "boutique", waitFlags{}, true); err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if f.retriedProj != "" || !strings.Contains(buf.String(), "Nothing was sent") {
		t.Errorf("a dry run must not call the server: %q %s", f.retriedProj, buf.String())
	}
	if err := runProjectRetrySync(context.Background(), &fakeClient{err: errBoom}, testPrinter(&buf, "table"), "boutique", waitFlags{}, false); !errors.Is(err, errBoom) {
		t.Errorf("want the error propagated, got %v", err)
	}
	if shortSHA("abc") != "abc" || shortSHA("abcdef0123") != "abcdef0" {
		t.Error("shortSHA")
	}
}

func TestProjectManagementHelpers(t *testing.T) {
	if err := requiredInput("the repository")(" "); err == nil || !strings.Contains(err.Error(), "the repository is required") {
		t.Errorf("an empty answer must be refused: %v", err)
	}
	if err := requiredInput("the repository")("acme/shop"); err != nil {
		t.Errorf("an answer must pass: %v", err)
	}
	if deref(nil) != "" || deref(strp("x")) != "x" {
		t.Error("deref")
	}
}

func TestProjectUpdatePrompts_ReportAFailedForm(t *testing.T) {
	resetFlagsAroundTest(t)
	tailFormsTTY(t)
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return errBoom }
	t.Cleanup(func() { runHuhForm = prev })
	if _, err := promptGitTarget(gitTarget{}); !errors.Is(err, errBoom) {
		t.Errorf("promptGitTarget: want the form's error, got %v", err)
	}
	if _, err := promptRescanOnPush(); !errors.Is(err, errBoom) {
		t.Errorf("promptRescanOnPush: want the form's error, got %v", err)
	}
}

// TestProjectManagementCommands_RefusalsAndFailuresExit drives the real command tree through every
// way the management and retry commands stop: a bad flag, a project named twice, a pipeline with
// nothing to confirm or ask, a missing login, and a control plane that refuses the change.
func TestProjectManagementCommands_RefusalsAndFailuresExit(t *testing.T) {
	cases := []struct {
		name   string
		server *projServer
		args   []string
	}{
		{"an unknown mode", &projServer{}, []string{"project", "update", "web", "--manage-in", "svn"}},
		{"update names the project twice", &projServer{}, []string{"project", "update", "web", "--project", "api", "--cancel-switch"}},
		{"retry names the project twice", &projServer{}, []string{"project", "retry-sync", "web", "--project", "api"}},
		{"ui with nothing to confirm", &projServer{}, []string{"project", "update", "web", "--manage-in", "ui", "--no-input"}},
		{"git with nothing to ask", &projServer{}, []string{"project", "update", "web", "--manage-in", "git", "--no-input"}},
		{"git refused", &projServer{failOnPost: []string{"/settings/management"}}, []string{"project", "update", "web", "--manage-in", "git", "--repo", "acme/web"}},
		{"ui refused", &projServer{failOnPost: []string{"/settings/management"}}, []string{"project", "update", "web", "--manage-in", "ui", "--yes"}},
		{"cancel refused", &projServer{failOnPost: []string{"/settings/management"}}, []string{"project", "update", "web", "--cancel-switch"}},
		{"retry refused", &projServer{failOnPost: []string{"/sync/retry"}}, []string{"project", "retry-sync", "web"}},
		{"re-scan with nothing to ask", &projServer{}, []string{"project", "update", "web", "--no-input"}},
		{"re-scan refused", &projServer{failOnPost: []string{"/settings"}}, []string{"project", "update", "web", "--rescan-on-push"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := projEnv(t, c.server)
			if !h.run(c.args...) {
				t.Errorf("%v should have exited", c.args)
			}
		})
	}
}

func TestProjectManagementCommands_NeedALogin(t *testing.T) {
	for _, args := range [][]string{
		{"project", "update", "web", "--cancel-switch"},
		{"project", "retry-sync", "web"},
	} {
		h := projEnv(t, &projServer{})
		// A fresh home with no credentials in it, wherever this OS keeps them.
		isolatedHome(t)
		if !h.run(args...) {
			t.Errorf("%v without a login should have exited", args)
		}
	}
}
