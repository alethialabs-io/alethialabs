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

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// fakeAttentionLister answers GetJobsAttention with a fixed page and records the status it was asked for.
type fakeAttentionLister struct {
	page   *api.JobsPage
	err    error
	status string
}

func (f *fakeAttentionLister) GetJobsAttention(status string) (*api.JobsPage, error) {
	f.status = status
	return f.page, f.err
}

func TestJobsListStatusAllowed_TakesDriftAndTheEnum(t *testing.T) {
	for _, s := range []string{"drift", "DRIFT", "failed", "QUEUED"} {
		if !jobsListStatusAllowed(s) {
			t.Errorf("--status %q is refused", s)
		}
	}
	if jobsListStatusAllowed("PROCESSNG") {
		t.Error("a misspelled status is accepted")
	}
	if got := jobsListWireStatus("Drift"); got != "drift" {
		t.Errorf("drift goes on the wire as %q", got)
	}
	if got := jobsListWireStatus("failed"); got != "FAILED" {
		t.Errorf("a job status goes on the wire as %q", got)
	}
}

func TestJobsAttention_TheTableSaysWhyFirst(t *testing.T) {
	f := &fakeAttentionLister{page: &api.JobsPage{Jobs: []api.ProvisionJob{
		{ID: "j1", JobType: "PLAN", Status: "SUCCESS", ProjectName: "shop", Attention: "waiting"},
		{ID: "j2", JobType: "DEPLOY", Status: "FAILED", ProjectName: "shop", Attention: "failed"},
	}}}
	result, err := fetchJobsAttention(f, "drift")
	if err != nil {
		t.Fatal(err)
	}
	if f.status != "drift" {
		t.Errorf("asked for status %q", f.status)
	}
	var out bytes.Buffer
	if err := result.print(&Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatTable}); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	for _, want := range []string{"Why", "Waiting for approval", "Failed, not re-run"} {
		if !strings.Contains(text, want) {
			t.Errorf("the table lacks %q:\n%s", want, text)
		}
	}
	if strings.Index(text, "Waiting for approval") > strings.Index(text, "Failed, not re-run") {
		t.Error("the table reorders the server's ranking")
	}
}

func TestJobsAttention_JSONCarriesTheReason(t *testing.T) {
	f := &fakeAttentionLister{page: &api.JobsPage{Jobs: []api.ProvisionJob{{ID: "j1", Status: "QUEUED", Attention: "queued"}}}}
	result, err := fetchJobsAttention(f, "")
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := result.print(&Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatJSON}); err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		Jobs []struct {
			Attention string `json:"attention"`
		} `json:"jobs"`
	}
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil {
		t.Fatalf("not one JSON object: %v\n%s", err, out.String())
	}
	if len(decoded.Jobs) != 1 || decoded.Jobs[0].Attention != "queued" {
		t.Errorf("got %+v", decoded.Jobs)
	}
}

func TestJobsAttention_EmptyIsOneSentenceAndAnEmptyArray(t *testing.T) {
	result, err := fetchJobsAttention(&fakeAttentionLister{page: &api.JobsPage{}}, "")
	if err != nil {
		t.Fatal(err)
	}
	var table bytes.Buffer
	if err := result.print(&Printer{Out: &table, Err: &bytes.Buffer{}, Format: ui.FormatTable}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(table.String(), jobsAttentionEmptyState) {
		t.Errorf("empty table reads %q", table.String())
	}
	var js bytes.Buffer
	if err := result.print(&Printer{Out: &js, Err: &bytes.Buffer{}, Format: ui.FormatJSON}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(js.String(), `"jobs": []`) && !strings.Contains(js.String(), `"jobs":[]`) {
		t.Errorf("empty JSON is not an empty array: %s", js.String())
	}
}

func TestJobsAttention_AFailedReadIsAnError(t *testing.T) {
	if _, err := fetchJobsAttention(&fakeAttentionLister{err: errors.New("boom")}, ""); err == nil {
		t.Fatal("a failed read printed nothing and said nothing")
	}
}

// TestJobsCmd_AttentionRunsThroughTheRealTree drives `jobs list --attention` end to end: the paging
// flags are refused offline, and the request asks for attention with the status the server reads.
func TestJobsCmd_AttentionRunsThroughTheRealTree(t *testing.T) {
	for _, args := range [][]string{
		{"jobs", "list", "--attention", "--all", "--output", "json"},
		{"jobs", "list", "--attention", "--offset", "5", "--output", "json"},
	} {
		s, run := jobsCmdEnv(t)
		if code := run(args...); code == 0 {
			t.Errorf("%v was accepted", args)
		}
		if s.count() != 0 {
			t.Errorf("%v made %d requests before refusing", args, s.count())
		}
	}

	s, run := jobsCmdEnv(t)
	if code := run("jobs", "list", "--attention", "--status", "drift", "--output", "json"); code != 0 {
		t.Fatalf("`jobs list --attention --status drift` exited %d", code)
	}
	if !strings.Contains(s.listQuery, "attention=true") || !strings.Contains(s.listQuery, "status=drift") {
		t.Errorf("the request carried %q, want attention=true and status=drift", s.listQuery)
	}

	s2, run2 := jobsCmdEnv(t)
	if code := run2("jobs", "list", "--attention"); code != 0 {
		t.Fatalf("`jobs list --attention` as a table exited %d", code)
	}
	if !strings.Contains(s2.listQuery, "attention=true") {
		t.Errorf("the request carried %q", s2.listQuery)
	}
}

func TestJobsAttention_AnUnknownReasonIsShownAsTheServerSaidIt(t *testing.T) {
	spec := jobsAttentionResult{Jobs: []api.ProvisionJob{{ID: "j1", JobType: "PLAN", Status: "QUEUED", Attention: "stalled"}}}.Table()
	if len(spec.Rows) != 1 || spec.Rows[0][0] != "stalled" || spec.Columns[0] != "Why" {
		t.Errorf("got %+v", spec)
	}
}

// TestJobsCmd_AttentionStopsLoggedOutAndOnAFailedRead pins the two ways the attention read cannot
// happen: no credential stops before any request, and a control plane answering 500 is an error
// rather than "Nothing needs attention."
func TestJobsCmd_AttentionStopsLoggedOutAndOnAFailedRead(t *testing.T) {
	args := []string{"jobs", "list", "--attention", "--output", "json", "--no-input"}

	s, run := jobsCmdEnv(t)
	isolatedHome(t) // no credentials written
	t.Setenv(ServiceTokenEnv, "")
	if code := run(args...); code == 0 {
		t.Error("--attention with no credential exited 0")
	}
	if s.count() != 0 {
		t.Errorf("a logged-out run made %d requests", s.count())
	}

	_, run2 := jobsCmdEnv(t)
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "down", http.StatusInternalServerError)
	}))
	t.Cleanup(down.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", down.URL)
	if code := run2(args...); code == 0 {
		t.Error("--attention against a failing control plane exited 0")
	}
}
