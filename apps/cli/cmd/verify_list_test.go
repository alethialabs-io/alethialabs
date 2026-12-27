// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// fakeEvidence serves pages in order and records what it was asked.
type fakeEvidence struct {
	envPages  []*api.EvidencePage
	excPages  []*api.EvidenceExceptionsPage
	envAsked  []api.ListEvidenceParams
	excCursor []string
}

func (f *fakeEvidence) ListEvidence(p api.ListEvidenceParams) (*api.EvidencePage, error) {
	f.envAsked = append(f.envAsked, p)
	return f.envPages[len(f.envAsked)-1], nil
}

func (f *fakeEvidence) ListEvidenceExceptions(cursor string, _ int) (*api.EvidenceExceptionsPage, error) {
	f.excCursor = append(f.excCursor, cursor)
	return f.excPages[len(f.excCursor)-1], nil
}

func sampleEvidenceEnv() api.EvidenceEnvironment {
	drifted := "drifted"
	return api.EvidenceEnvironment{
		ProjectName: "web", EnvironmentName: "prod", Attention: &drifted, States: []string{"drift"},
		Verify:     &api.EvidenceVerify{JobID: "j1", JobType: "DEPLOY", Verdict: "pass"},
		Signature:  &api.EvidenceSignature{OK: true, Verified: true, Trust: "platform"},
		Drift:      &api.EvidenceDrift{Drifted: 3},
		Exceptions: []api.EvidenceExceptionRef{{JobID: "j0"}},
	}
}

func TestVerifyList_AllWalksEveryPage(t *testing.T) {
	f := &fakeEvidence{envPages: []*api.EvidencePage{
		{Environments: []api.EvidenceEnvironment{sampleEvidenceEnv()}, NextCursor: strp("c2")},
		{Environments: []api.EvidenceEnvironment{sampleEvidenceEnv()}},
	}}
	result, err := runVerifyList(f, api.ListEvidenceParams{State: []string{"drift"}}, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Environments) != 2 || result.NextCursor != nil {
		t.Errorf("got %+v", result)
	}
	if len(f.envAsked) != 2 || f.envAsked[1].Cursor != "c2" || f.envAsked[1].State[0] != "drift" {
		t.Errorf("asked %+v", f.envAsked)
	}
}

func TestVerifyList_OnePageNamesTheNextCursor(t *testing.T) {
	f := &fakeEvidence{envPages: []*api.EvidencePage{{Environments: []api.EvidenceEnvironment{sampleEvidenceEnv()}, NextCursor: strp("c2")}}}
	result, err := runVerifyList(f, api.ListEvidenceParams{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	if err := result.print(&Printer{Out: &out, Err: &errOut, Format: ui.FormatTable}); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"web", "prod", "Drifted", "pass (deploy)", "matches (platform key)", "3 drifted"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("table lacks %q:\n%s", want, out.String())
		}
	}
	if !strings.Contains(errOut.String(), "--cursor c2") {
		t.Errorf("no next-page note: %q", errOut.String())
	}
}

func TestEvidenceCells_SayWhatIsMissing(t *testing.T) {
	never := api.EvidenceEnvironment{}
	if got := evidenceVerdictCell(never); got != "never verified" {
		t.Errorf("verdict %q", got)
	}
	if got := evidenceSignatureCell(nil); got != "no receipt" {
		t.Errorf("signature %q", got)
	}
	if got := evidenceSignatureCell(&api.EvidenceSignature{Verified: true, Trust: "self"}); got != "matches, key not vouched for" {
		t.Errorf("self-signed %q", got)
	}
	if got := evidenceSignatureCell(&api.EvidenceSignature{}); got != "does not match" {
		t.Errorf("altered %q", got)
	}
	if got := evidenceDriftCell(never); got != "not checked" {
		t.Errorf("drift %q", got)
	}
	if got := evidenceAttentionCell(api.EvidenceEnvironment{Destroyed: true}); got != "Torn down" {
		t.Errorf("destroyed %q", got)
	}
}

func TestVerifyExceptions_PrintsTypedTextAsData(t *testing.T) {
	note := "done"
	f := &fakeEvidence{excPages: []*api.EvidenceExceptionsPage{{Exceptions: []api.EvidenceException{
		{JobID: "j1", Controls: []string{"CKV_AWS_1"}, Reason: "vendor fix\x1b[2Jpending", By: "Maya", Active: true},
		{JobID: "j2", Reason: "old", By: "Ola", Ended: &api.EvidenceExceptionEnd{By: "Maya", Note: &note}},
	}}}}
	result, err := runVerifyExceptions(f, "", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := result.print(&Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatTable}); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	if strings.Contains(text, "\x1b[2J") {
		t.Error("a typed escape sequence reached the terminal")
	}
	for _, want := range []string{"in force", "ended early by Maya", "whole organization", "CKV_AWS_1"} {
		if !strings.Contains(text, want) {
			t.Errorf("table lacks %q:\n%s", want, text)
		}
	}
}

func TestVerifyList_RefusesAnUnknownState(t *testing.T) {
	if _, err := closedValues("state", []string{"drift,broken"}, evidenceStates); err == nil {
		t.Error("an unknown --state was accepted")
	}
	if err := checkPageLimit(101); err == nil {
		t.Error("--limit 101 was accepted")
	}
}

// TestVerifyCmds_RunThroughTheRealTree drives both commands end to end against the jobs fake: each
// reads its own route, and a bad flag is refused before anything is asked.
func TestVerifyCmds_RunThroughTheRealTree(t *testing.T) {
	s, run := jobsCmdEnv(t)
	if code := run("verify", "list", "--state", "drift", "--output", "json"); code != 0 {
		t.Fatalf("`verify list` exited %d", code)
	}
	if !s.saw("GET", "/api/cli/evidence") {
		t.Errorf("verify list did not read the evidence route: %v", s.requests)
	}

	s2, run2 := jobsCmdEnv(t)
	if code := run2("verify", "exceptions"); code != 0 {
		t.Fatalf("`verify exceptions` exited %d", code)
	}
	if !s2.saw("GET", "/api/cli/evidence/exceptions") {
		t.Errorf("verify exceptions did not read its route: %v", s2.requests)
	}

	for _, args := range [][]string{
		{"verify", "list", "--state", "broken"},
		{"verify", "list", "--limit", "500"},
		{"verify", "exceptions", "--limit", "500"},
	} {
		s3, run3 := jobsCmdEnv(t)
		if code := run3(args...); code == 0 {
			t.Errorf("%v was accepted", args)
		}
		if s3.count() != 0 {
			t.Errorf("%v made %d requests before refusing", args, s3.count())
		}
	}
}

func TestVerifyListStateFor_TheFlagWinsAndAHeadlessRunIsServed(t *testing.T) {
	jobsCmdResetFlags()
	t.Cleanup(jobsCmdResetFlags)
	if err := verifyListCmd.Flags().Set("state", "drift"); err != nil {
		t.Fatal(err)
	}
	got, err := verifyListStateFor(verifyListCmd, []string{"drift"})
	if err != nil || len(got) != 1 || got[0] != "drift" {
		t.Errorf("got %v, %v", got, err)
	}
}

func TestPromptEvidenceStates_AnUnshownPickerIsAnError(t *testing.T) {
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return errors.New("no terminal") }
	t.Cleanup(func() { runHuhForm = prev })
	if _, err := promptEvidenceStates(); err == nil {
		t.Error("a picker that could not be shown answered")
	}
	if next, err := promptNextPage("More?"); err == nil || next != pageStop {
		t.Errorf("got %q, %v", next, err)
	}
}
