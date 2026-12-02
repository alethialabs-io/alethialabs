// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// `alethia changes open-pr` (#8481): a git-managed project's staged changes as a pull request.

// fakeChangeOpener answers OpenChangePullRequest with a fixed answer and records the project.
type fakeChangeOpener struct {
	got     *api.ChangePullRequest
	err     error
	project string
	calls   int
}

// OpenChangePullRequest records the call and answers the fixed result.
func (f *fakeChangeOpener) OpenChangePullRequest(project string) (*api.ChangePullRequest, error) {
	f.calls++
	f.project = project
	return f.got, f.err
}

func TestChangesOpenPR_ANewRenderIsQueuedAndNamed(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeChangeOpener{got: &api.ChangePullRequest{
		ProjectID: "p-1", JobID: "job-1", Branch: "alethia/change-p-1-abc", Created: true, State: api.ChangePullRequestRendering,
	}}
	if err := runChangesOpenPR(f, testPrinter(&buf, "json"), "shop", false); err != nil {
		t.Fatalf("runChangesOpenPR: %v", err)
	}
	if f.project != "shop" {
		t.Errorf("project = %q, want shop", f.project)
	}
	var doc struct {
		ID     string `json:"id"`
		Kind   string `json:"kind"`
		Action string `json:"action"`
		Job    *JobRef
		Object api.ChangePullRequest `json:"object"`
	}
	if err := json.Unmarshal(buf.Bytes(), &doc); err != nil {
		t.Fatalf("json: %v (%s)", err, buf.String())
	}
	if doc.ID != "p-1" || doc.Kind != changesKindPullRequest || doc.Action != string(ResultQueued) {
		t.Errorf("result = %+v", doc)
	}
	if doc.Job == nil || doc.Job.ID != "job-1" || doc.Job.Type != string(types.JobTypeDesignFile) {
		t.Errorf("job = %+v", doc.Job)
	}
	if doc.Object.Branch != "alethia/change-p-1-abc" {
		t.Errorf("object = %+v", doc.Object)
	}

	buf.Reset()
	if err := runChangesOpenPR(f, testPrinter(&buf, "table"), "shop", false); err != nil {
		t.Fatalf("table: %v", err)
	}
	for _, want := range []string{"Rendering the staged changes", "job-1", "alethia/change-p-1-abc", "alethia changes open-pr"} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("want %q in %q", want, buf.String())
		}
	}
}

func TestChangesOpenPR_ARenderInFlightIsUnchanged(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeChangeOpener{got: &api.ChangePullRequest{ProjectID: "p-1", JobID: "job-1", Branch: "b", State: api.ChangePullRequestRendering}}
	if err := runChangesOpenPR(f, testPrinter(&buf, "table"), "shop", false); err != nil {
		t.Fatalf("runChangesOpenPR: %v", err)
	}
	if !strings.Contains(buf.String(), "already rendering") {
		t.Errorf("want the in-flight sentence in %q", buf.String())
	}
	if got := changePullRequestResult(f.got).Action; got != ResultUnchanged {
		t.Errorf("action = %q, want unchanged", got)
	}
}

func TestChangesOpenPR_AnOpenedPullRequestIsPrinted(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeChangeOpener{got: &api.ChangePullRequest{
		ProjectID: "p-1", JobID: "job-1", Branch: "b", State: api.ChangePullRequestOpened,
		PullRequest: &api.ChangePullRequestLink{Number: 7, URL: "https://github.com/o/r/pull/7", Conflict: "none"},
	}}
	if err := runChangesOpenPR(f, testPrinter(&buf, "table"), "shop", false); err != nil {
		t.Fatalf("runChangesOpenPR: %v", err)
	}
	if !strings.Contains(buf.String(), "#7 is open: https://github.com/o/r/pull/7") {
		t.Errorf("want the pull request in %q", buf.String())
	}
	if strings.Contains(buf.String(), "needs attention") {
		t.Errorf("a pull request with no conflict needs no attention: %q", buf.String())
	}

	buf.Reset()
	f.got.PullRequest.Conflict = "component_conflict"
	if err := runChangesOpenPR(f, testPrinter(&buf, "table"), "shop", false); err != nil {
		t.Fatalf("runChangesOpenPR: %v", err)
	}
	if !strings.Contains(buf.String(), "needs attention (component_conflict)") {
		t.Errorf("want the conflict named in %q", buf.String())
	}
}

func TestChangesOpenPR_DryRunSendsNothing(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeChangeOpener{}
	if err := runChangesOpenPR(f, testPrinter(&buf, "json"), "shop", true); err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if f.calls != 0 {
		t.Error("a dry run must not call the server")
	}
	if !strings.Contains(buf.String(), `"project": "shop"`) || !strings.Contains(buf.String(), `"dry_run": true`) {
		t.Errorf("dry run should print the request: %s", buf.String())
	}
	buf.Reset()
	if err := runChangesOpenPR(f, testPrinter(&buf, "table"), "shop", true); err != nil {
		t.Fatalf("dry run table: %v", err)
	}
	if !strings.Contains(buf.String(), "Would open a pull request from the staged changes of project shop") {
		t.Errorf("table dry run: %s", buf.String())
	}
}

func TestChangesOpenPR_ErrorsAreReported(t *testing.T) {
	var buf bytes.Buffer
	notFound := &api.APIError{StatusCode: http.StatusNotFound, Message: "Project not found", Code: "not_found"}
	err := runChangesOpenPR(&fakeChangeOpener{err: notFound}, testPrinter(&buf, "table"), "gone", false)
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Hint != "alethia project list" {
		t.Errorf("a missing project should hint the list: %v", err)
	}
	if err := runChangesOpenPR(&fakeChangeOpener{}, testPrinter(&buf, "table"), "shop", false); err == nil {
		t.Error("an empty answer must be an error, not a blank success")
	}
	if buf.Len() != 0 {
		t.Errorf("a failure wrote to stdout: %q", buf.String())
	}
}

// changesEnv is a signed-in CLI pointed at a fake control plane that answers the open-pr route with
// status and body, recording every request.
func changesEnv(t *testing.T, status int, body map[string]any) (func(args ...string) error, *[]string) {
	t.Helper()
	var calls []string
	credsPath := isolatedHome(t)
	tok := makeToken(t, time.Now().Add(time.Hour))
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	// The whole tree, so a --dry-run or --project one run left set cannot decide the next run's arm.
	resetAllFlags()
	t.Cleanup(resetAllFlags)
	return func(args ...string) error {
		execRootArgs(args)
		return rootCmd.Execute()
	}, &calls
}

func TestChangesOpenPRCmd_PostsTheProjectsRoute(t *testing.T) {
	run, calls := changesEnv(t, http.StatusCreated, map[string]any{
		"project_id": "p-1", "job_id": "job-1", "branch": "b", "created": true, "state": "rendering", "pull_request": nil,
	})
	var exited bool
	var code int
	stdout, stderr := captureStreams(t, func() {
		exited, code, _ = connInvoke(t, run, "changes", "open-pr", "-p", "shop", "-o", "json")
	})
	if exited {
		t.Fatalf("unexpected exit %d: %s", code, stderr)
	}
	if len(*calls) != 1 || (*calls)[0] != "POST /api/cli/projects/shop/changes/pull-request" {
		t.Errorf("calls = %v", *calls)
	}
	if !strings.Contains(stdout, `"job-1"`) {
		t.Errorf("stdout = %q", stdout)
	}
}

func TestChangesOpenPRCmd_DryRunSendsNothing(t *testing.T) {
	run, calls := changesEnv(t, http.StatusOK, map[string]any{})
	var exited bool
	stdout, _ := captureStreams(t, func() {
		exited, _, _ = connInvoke(t, run, "changes", "open-pr", "-p", "shop", "--dry-run", "-o", "json")
	})
	if exited || len(*calls) != 0 {
		t.Errorf("exited=%v calls=%v", exited, *calls)
	}
	if !strings.Contains(stdout, `"dry_run": true`) {
		t.Errorf("stdout = %q", stdout)
	}
}

func TestChangesOpenPRCmd_RefusalsAreTyped(t *testing.T) {
	t.Run("no project and nobody to ask", func(t *testing.T) {
		run, calls := changesEnv(t, http.StatusOK, map[string]any{})
		var exited bool
		var code int
		stdout, stderr := captureStreams(t, func() {
			exited, code, _ = connInvoke(t, run, "changes", "open-pr", "--no-input")
		})
		if !exited || code != clierr.ExitInputRequired {
			t.Errorf("exited=%v code=%d, want exit %d", exited, code, clierr.ExitInputRequired)
		}
		if stdout != "" || len(*calls) != 0 {
			t.Errorf("a refusal wrote %q and sent %v", stdout, *calls)
		}
		if !strings.Contains(stderr, "--project") {
			t.Errorf("stderr does not name --project: %q", stderr)
		}
	})

	t.Run("the board's refusal, in its words", func(t *testing.T) {
		run, _ := changesEnv(t, http.StatusConflict, map[string]any{
			"error": "Nothing is staged in this project, so there is nothing to propose.", "code": "nothing_staged",
			"hint": "Stage a change on the project's board first.", "kinds": []string{},
		})
		var exited bool
		var code int
		stdout, stderr := captureStreams(t, func() {
			exited, code, _ = connInvoke(t, run, "changes", "open-pr", "-p", "shop")
		})
		if !exited || code != clierr.ExitConflict {
			t.Errorf("exited=%v code=%d, want exit %d", exited, code, clierr.ExitConflict)
		}
		if stdout != "" {
			t.Errorf("a refusal wrote to stdout: %q", stdout)
		}
		for _, want := range []string{"Nothing is staged", "Stage a change on the project's board first."} {
			if !strings.Contains(stderr, want) {
				t.Errorf("stderr does not say %q: %q", want, stderr)
			}
		}
	})

	t.Run("signed out", func(t *testing.T) {
		run, calls := changesEnv(t, http.StatusOK, map[string]any{})
		isolatedHome(t)
		var exited bool
		_, stderr := captureStreams(t, func() {
			exited, _, _ = connInvoke(t, run, "changes", "open-pr", "-p", "shop", "--no-input")
		})
		if !exited || !strings.Contains(stderr, "alethia login") {
			t.Errorf("exited=%v, want a refusal naming alethia login: %q", exited, stderr)
		}
		if len(*calls) != 0 {
			t.Errorf("signed out and still sent %v", *calls)
		}
	})
}
