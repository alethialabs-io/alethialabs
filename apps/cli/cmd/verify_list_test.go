// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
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

// verifyStubPrompts answers the two pickers for one test and puts a terminal under the command.
func verifyStubPrompts(t *testing.T, states func() (string, error), next func(string) (string, error)) {
	t.Helper()
	// The root's PersistentPreRun recomputes noInputMode from stdin on every run, so the terminal
	// has to be stdin's answer, not the package global's; and an agent marker in the environment
	// would turn prompts off as well.
	t.Setenv(AgentEnv, "no")
	prevIn, prevForm, prevMode := stdinIsTTY, interactiveOutIsTTY, noInputMode
	stdinIsTTY = func() bool { return true }
	interactiveOutIsTTY = func() bool { return true }
	noInputMode = false
	prevStates, prevNext := promptEvidenceStates, promptNextPage
	if states != nil {
		promptEvidenceStates = states
	}
	if next != nil {
		promptNextPage = next
	}
	t.Cleanup(func() {
		promptEvidenceStates, promptNextPage = prevStates, prevNext
		stdinIsTTY, interactiveOutIsTTY, noInputMode = prevIn, prevForm, prevMode
	})
}

func TestVerifyList_TheTableNamesTheNextPageAndResolvesTheProject(t *testing.T) {
	s, run := jobsCmdEnv(t)
	var code int
	stdout, stderr := captureStreams(t, func() {
		code = run("verify", "list", "--project", "web", "--cloud", "aws", "--search", "pro", "--limit", "5")
	})
	if code != 0 {
		t.Fatalf("exited %d: %s", code, stderr)
	}
	if len(s.evidenceQueries) != 1 || !strings.Contains(s.evidenceQueries[0], "project=p-web-0001") || !strings.Contains(s.evidenceQueries[0], "limit=5") {
		t.Errorf("asked %v", s.evidenceQueries)
	}
	if !strings.Contains(stdout, "Drifted") && !strings.Contains(stdout, "2 drifted") {
		t.Errorf("the table lacks the row:\n%s", stdout)
	}
	if !strings.Contains(stdout+stderr, "--cursor c2") {
		t.Errorf("the next page was not named:\nstdout %s\nstderr %s", stdout, stderr)
	}
}

func TestVerifyList_AllWalksTheRouteAndAnUnknownProjectIsRefused(t *testing.T) {
	s, run := jobsCmdEnv(t)
	if code := run("verify", "list", "--all", "-o", "json"); code != 0 {
		t.Fatalf("exited %d", code)
	}
	if len(s.evidenceQueries) != 2 || !strings.Contains(s.evidenceQueries[1], "cursor=c2") {
		t.Errorf("asked %v", s.evidenceQueries)
	}

	s2, run2 := jobsCmdEnv(t)
	if code := run2("verify", "list", "--project", "nope", "-o", "json"); code == 0 {
		t.Error("an unknown project was accepted")
	}
	if len(s2.evidenceQueries) != 0 {
		t.Errorf("read evidence for an unknown project: %v", s2.evidenceQueries)
	}
}

func TestVerifyList_APersonWithNoFilterIsAskedWhichStates(t *testing.T) {
	verifyStubPrompts(t, func() (string, error) { return evidenceNeedsAttention, nil }, nil)
	s, run := jobsCmdEnv(t)
	if code := run("verify", "list"); code != 0 {
		t.Fatalf("exited %d", code)
	}
	if len(s.evidenceQueries) != 1 || !strings.Contains(s.evidenceQueries[0], "state=never") {
		t.Errorf("asked %v", s.evidenceQueries)
	}

	verifyStubPrompts(t, func() (string, error) { return "", nil }, nil)
	s2, run2 := jobsCmdEnv(t)
	if code := run2("verify", "list"); code != 0 {
		t.Fatalf("exited %d", code)
	}
	if len(s2.evidenceQueries) != 1 || strings.Contains(s2.evidenceQueries[0], "state=") {
		t.Errorf("every environment was narrowed: %v", s2.evidenceQueries)
	}

	verifyStubPrompts(t, func() (string, error) { return "", errors.New("no tty") }, nil)
	s3, run3 := jobsCmdEnv(t)
	if code := run3("verify", "list"); code != 0 {
		t.Fatalf("a picker that could not be shown stopped the command: %d", code)
	}
	if len(s3.evidenceQueries) != 1 {
		t.Errorf("asked %v", s3.evidenceQueries)
	}

	verifyStubPrompts(t, func() (string, error) { return "", huh.ErrUserAborted }, nil)
	s4, run4 := jobsCmdEnv(t)
	if code := run4("verify", "list"); code == 0 {
		t.Error("an aborted picker listed anyway")
	}
	if len(s4.evidenceQueries) != 0 {
		t.Errorf("asked %v", s4.evidenceQueries)
	}
}

func TestVerifyExceptions_APersonPagesOnByAnswering(t *testing.T) {
	asked := 0
	verifyStubPrompts(t, nil, func(string) (string, error) { asked++; return pageRest, nil })
	s, run := jobsCmdEnv(t)
	if code := run("verify", "exceptions"); code != 0 {
		t.Fatalf("exited %d", code)
	}
	if asked != 1 || len(s.evidenceQueries) != 2 || !strings.Contains(s.evidenceQueries[1], "cursor=c2") {
		t.Errorf("asked %d times, read %v", asked, s.evidenceQueries)
	}

	verifyStubPrompts(t, nil, func(string) (string, error) { return pageStop, nil })
	s2, run2 := jobsCmdEnv(t)
	if code := run2("verify", "exceptions"); code != 0 {
		t.Fatalf("exited %d", code)
	}
	if len(s2.evidenceQueries) != 1 {
		t.Errorf("stopping read on: %v", s2.evidenceQueries)
	}

	s3, run3 := jobsCmdEnv(t)
	if code := run3("verify", "exceptions", "--all", "-o", "json"); code != 0 {
		t.Fatalf("exited %d", code)
	}
	if len(s3.evidenceQueries) != 2 {
		t.Errorf("--all read %v", s3.evidenceQueries)
	}
}

// failingEvidence refuses every read.
type failingEvidence struct{}

func (failingEvidence) ListEvidence(api.ListEvidenceParams) (*api.EvidencePage, error) {
	return nil, errors.New("down")
}

func (failingEvidence) ListEvidenceExceptions(string, int) (*api.EvidenceExceptionsPage, error) {
	return nil, errors.New("down")
}

func TestVerifyReads_AFailedOrEmptyAnswer(t *testing.T) {
	if _, err := runVerifyList(failingEvidence{}, api.ListEvidenceParams{}, false); err == nil {
		t.Error("a failed evidence read returned no error")
	}
	if _, err := runVerifyExceptions(failingEvidence{}, "", 0, false); err == nil {
		t.Error("a failed exceptions read returned no error")
	}
	empty := &fakeEvidence{envPages: []*api.EvidencePage{nil}, excPages: []*api.EvidenceExceptionsPage{nil}}
	list, err := runVerifyList(empty, api.ListEvidenceParams{}, true)
	if err != nil || len(list.Environments) != 0 {
		t.Errorf("got %+v, %v", list, err)
	}
	exc, err := runVerifyExceptions(empty, "", 0, true)
	if err != nil || len(exc.Exceptions) != 0 {
		t.Errorf("got %+v, %v", exc, err)
	}
	var out bytes.Buffer
	p := &Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatTable}
	if err := list.print(p); err != nil {
		t.Fatal(err)
	}
	if err := exc.print(p); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"No environments match.", "No verification exceptions have been recorded."} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("lacks %q:\n%s", want, out.String())
		}
	}
}

func TestEvidenceCells_EveryAnswer(t *testing.T) {
	odd := "something-new"
	env := api.EvidenceEnvironment{
		Attention: &odd,
		Drift:     &api.EvidenceDrift{InSync: true},
		Security:  &api.EvidenceSecurity{Scanned: true, Critical: 1, High: 2},
	}
	if got := evidenceAttentionCell(env); got != odd {
		t.Errorf("unknown attention %q", got)
	}
	if got := evidenceAttentionCell(api.EvidenceEnvironment{}); got != "" {
		t.Errorf("no attention %q", got)
	}
	if got := evidenceDriftCell(env); got != "in sync" {
		t.Errorf("drift %q", got)
	}
	if got := evidenceSecurityCell(env); got != "1 critical, 2 high" {
		t.Errorf("security %q", got)
	}
	if got := evidenceSecurityCell(api.EvidenceEnvironment{}); got != "not scanned" {
		t.Errorf("unscanned %q", got)
	}
	if got := evidenceSecurityCell(api.EvidenceEnvironment{Destroyed: true}); got != "" {
		t.Errorf("destroyed security %q", got)
	}
	if got := evidenceDriftCell(api.EvidenceEnvironment{Destroyed: true}); got != "" {
		t.Errorf("destroyed drift %q", got)
	}
	if spec := (verifyListResult{Environments: []api.EvidenceEnvironment{sampleEvidenceEnv()}}).Table(); len(spec.Rows) != 1 {
		t.Errorf("list csv %+v", spec)
	}
	expiry := "2026-04-09T12:00:00Z"
	spec := verifyExceptionsResult{Exceptions: []api.EvidenceException{{JobID: "j1", Expiry: &expiry}}}.Table()
	if len(spec.Rows) != 1 || spec.Rows[0][4] != "expired" || spec.Rows[0][5] == "no end" {
		t.Errorf("exceptions csv %+v", spec)
	}
}

func TestPromptEvidenceStates_AShownPickerAnswers(t *testing.T) {
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return nil }
	t.Cleanup(func() { runHuhForm = prev })
	if got, err := promptEvidenceStates(); err != nil || got != "" {
		t.Errorf("got %q, %v", got, err)
	}
	if got, err := promptNextPage("More?"); err != nil || got != pageNext {
		t.Errorf("got %q, %v", got, err)
	}
}

// TestVerifyCmds_ALoggedOutOrFailedReadIsFatal pins the two ways a read cannot happen: no
// credential stops the command before any request, and a control plane that answers 500 is an
// error rather than an empty list.
func TestVerifyCmds_ALoggedOutOrFailedReadIsFatal(t *testing.T) {
	for _, args := range [][]string{
		{"verify", "list", "--state", "drift", "-o", "json", "--no-input"},
		{"verify", "exceptions", "-o", "json", "--no-input"},
	} {
		s, run := jobsCmdEnv(t)
		isolatedHome(t) // no credentials written
		t.Setenv(ServiceTokenEnv, "")
		if code := run(args...); code == 0 {
			t.Errorf("%v with no credential exited 0", args)
		}
		if len(s.evidenceQueries) != 0 {
			t.Errorf("%v logged out still read %v", args, s.evidenceQueries)
		}

		_, run2 := jobsCmdEnv(t)
		down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "down", http.StatusInternalServerError)
		}))
		t.Cleanup(down.Close)
		t.Setenv("ALETHIA_WEB_ORIGIN", down.URL)
		if code := run2(args...); code == 0 {
			t.Errorf("%v against a failing control plane exited 0", args)
		}
	}
}
