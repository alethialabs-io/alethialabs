// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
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
