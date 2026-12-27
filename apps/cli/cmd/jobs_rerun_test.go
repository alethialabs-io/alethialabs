// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// fakeReRunner records the job it was asked to run again.
type fakeReRunner struct {
	asked []string
	out   *api.JobRerun
	err   error
}

func (f *fakeReRunner) RerunJob(jobID string) (*api.JobRerun, error) {
	f.asked = append(f.asked, jobID)
	return f.out, f.err
}

func TestJobRerun_TheResultIsTheNewJob(t *testing.T) {
	f := &fakeReRunner{out: &api.JobRerun{ID: "j2", RerunOf: "j1"}}
	result, err := runJobRerun(f, "j1", false)
	if err != nil {
		t.Fatal(err)
	}
	if result.ID != "j2" || result.Action != ResultCreated || result.DryRun {
		t.Errorf("got %+v", result)
	}
	if obj, ok := result.Object.(map[string]string); !ok || obj["rerun_of"] != "j1" {
		t.Errorf("object = %#v", result.Object)
	}
}

func TestJobRerun_DryRunSendsNothing(t *testing.T) {
	f := &fakeReRunner{}
	result, err := runJobRerun(f, "j1", true)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.asked) != 0 {
		t.Errorf("a dry run asked the control plane: %v", f.asked)
	}
	if !result.DryRun || result.ID != "j1" || result.Action != ResultUnchanged {
		t.Errorf("got %+v", result)
	}
}

func TestJobRerun_ARefusedDeployIsAConflictPointingAtTheJob(t *testing.T) {
	f := &fakeReRunner{err: &api.APIError{StatusCode: 409, Message: "A deploy applies a reviewed plan, so it runs again from a new one."}}
	_, err := runJobRerun(f, "d1", false)
	var e *clierr.Error
	if !errors.As(err, &e) {
		t.Fatalf("got %T %v", err, err)
	}
	if e.Exit != clierr.ExitConflict || e.Hint != "alethia jobs get d1" {
		t.Errorf("exit %d hint %q", e.Exit, e.Hint)
	}
}

func TestJobRerun_LatestConsidersFailedAndCancelledOnly(t *testing.T) {
	want := map[string]bool{string(types.JobStatusFailed): true, string(types.JobStatusCancelled): true}
	if len(rerunnableJobScope.Values) != len(want) {
		t.Fatalf("scope = %v", rerunnableJobScope.Values)
	}
	for _, v := range rerunnableJobScope.Values {
		if !want[v] {
			t.Errorf("scope holds %q", v)
		}
	}
}

func TestJobRerun_IsRegisteredAsANonDestructiveMutationWithADryRun(t *testing.T) {
	famApplyMeta(t)
	m, ok := commandRegistry().Lookup("alethia jobs rerun")
	if !ok || !m.Mutates || m.Destructive || m.DryRun != cmdmeta.DryRunClient {
		t.Errorf("jobs rerun = %+v", m)
	}
	if jobsRerunCmd.Flags().Lookup(cmdmeta.DryRunFlag) == nil {
		t.Error("jobs rerun declares a dry run and has no --dry-run flag")
	}
}

// TestJobsCmd_RerunRunsThroughTheRealTree drives `jobs rerun` end to end: an id is posted to its
// re-run route, --latest resolves through the selector first, and --dry-run posts nothing.
func TestJobsCmd_RerunRunsThroughTheRealTree(t *testing.T) {
	s, run := jobsCmdEnv(t)
	if code := run("jobs", "rerun", "job-older", "--output", "json"); code != 0 {
		t.Fatalf("`jobs rerun job-older` exited %d", code)
	}
	if !s.saw("POST", "/api/cli/jobs/job-older/rerun") {
		t.Errorf("no re-run was posted: %v", s.requests)
	}

	s2, run2 := jobsCmdEnv(t)
	if code := run2("jobs", "rerun", "--latest", "--status", "SUCCESS"); code != 0 {
		t.Fatalf("`jobs rerun --latest --status SUCCESS` exited %d", code)
	}
	posted := false
	for _, req := range s2.requests {
		posted = posted || (strings.HasPrefix(req, "POST /api/cli/jobs/") && strings.HasSuffix(req, "/rerun"))
	}
	if !posted {
		t.Errorf("--latest did not re-run the job it resolved: %v", s2.requests)
	}

	s3, run3 := jobsCmdEnv(t)
	if code := run3("jobs", "rerun", "job-older", "--dry-run"); code != 0 {
		t.Fatalf("`jobs rerun --dry-run` exited %d", code)
	}
	if s3.saw("POST", "/api/cli/jobs/job-older/rerun") {
		t.Error("a dry run posted the re-run")
	}
}

func TestJobRerun_AJobItCannotFindPointsAtTheFailures(t *testing.T) {
	f := &fakeReRunner{err: &api.APIError{StatusCode: 404, Message: "Job not found"}}
	_, err := runJobRerun(f, "gone", false)
	var e *clierr.Error
	if !errors.As(err, &e) {
		t.Fatalf("got %T %v", err, err)
	}
	if e.Hint != "alethia jobs list --status FAILED" {
		t.Errorf("hint %q", e.Hint)
	}
}

func TestJobsCmd_RerunRefusesAnIdWithLatestAndPostsNothing(t *testing.T) {
	s, run := jobsCmdEnv(t)
	if code := run("jobs", "rerun", "job-older", "--latest"); code == 0 {
		t.Fatal("`jobs rerun <id> --latest` succeeded")
	}
	if s.saw("POST", "/api/cli/jobs/job-older/rerun") {
		t.Error("a refused selection posted the re-run")
	}
}

// TestJobsCmd_RerunStopsLoggedOutAndOnAFailedPost pins the two ways a re-run cannot be queued: no
// credential stops before any request, and a control plane answering 500 is an error, never a
// "queued" line.
func TestJobsCmd_RerunStopsLoggedOutAndOnAFailedPost(t *testing.T) {
	args := []string{"jobs", "rerun", "job-older", "--output", "json", "--no-input"}

	s, run := jobsCmdEnv(t)
	isolatedHome(t) // no credentials written
	t.Setenv(ServiceTokenEnv, "")
	if code := run(args...); code == 0 {
		t.Error("a re-run with no credential exited 0")
	}
	if s.count() != 0 {
		t.Errorf("a logged-out re-run made %d requests", s.count())
	}

	_, run2 := jobsCmdEnv(t)
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "down", http.StatusInternalServerError)
	}))
	t.Cleanup(down.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", down.URL)
	if code := run2(args...); code == 0 {
		t.Error("a re-run against a failing control plane exited 0")
	}
}
