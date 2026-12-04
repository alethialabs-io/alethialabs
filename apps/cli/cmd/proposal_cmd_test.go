// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// `alethia proposal` end to end (#8730): the command line through the real client to a fake control
// plane, plus the forms and every branch of the renderers.

// readyProposalWire is a ready proposal at revision 4, as the control plane answers it.
func readyProposalWire() map[string]any {
	return map[string]any{
		"project_id": "p-1", "state": "ready", "proposal_id": "pr-1", "origin": "scan", "pending_scans": nil,
		"failure": nil, "revision": 4, "placement": map[string]any{"identity_id": "i-1", "provider": "aws", "region": "eu-west-1"},
		"changes": []map[string]any{
			{"key": "database:main", "op": "CREATE", "component_type": "database", "decision": "pending", "confidence": 0.9,
				"monthly_cost": 12.5, "cost_basis": "fallback", "reasons": 2, "verified_reasons": 1, "payload": map[string]any{"name": "main"}, "decided_by": nil},
		},
	}
}

// proposalEnv is a signed-in CLI pointed at a fake control plane that answers the proposal routes and
// the cloud-account list, recording every request.
func proposalEnv(t *testing.T) (func(args ...string) error, *[]string) {
	t.Helper()
	var calls []string
	credsPath := isolatedHome(t)
	tok := makeToken(t, time.Now().Add(time.Hour))
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		switch r.URL.Path {
		case "/api/cli/proposals":
			_ = json.NewEncoder(w).Encode(readyProposalWire())
		case "/api/cli/proposals/decisions":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id": "p-1", "proposal_id": "pr-1", "revision": 5, "environment_id": "e-1",
				"staged": []string{"database:main"}, "unstaged": []string{}, "changes": []any{},
			})
		case "/api/cli/proposals/placement":
			_ = json.NewEncoder(w).Encode(readyProposalWire())
		case "/api/cli/cloud-identities":
			_ = json.NewEncoder(w).Encode(map[string]any{"cloud_identities": []map[string]any{
				{"id": "i-2", "provider": "hetzner", "label": "prod-hz", "created_at": "2026-01-01T00:00:00Z"},
			}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	resetAllFlags()
	t.Cleanup(resetAllFlags)
	return func(args ...string) error {
		execRootArgs(args)
		return rootCmd.Execute()
	}, &calls
}

func TestProposalCmd_EachVerbReachesItsRoute(t *testing.T) {
	cases := []struct {
		name  string
		args  []string
		calls string
		out   string
	}{
		{"show", []string{"proposal", "show", "-p", "shop", "-o", "json"}, "GET /api/cli/proposals", `"revision": 4`},
		{"accept", []string{"proposal", "accept", "database:main", "-p", "shop", "-o", "json"},
			"GET /api/cli/proposals,POST /api/cli/proposals/decisions", `"staged"`},
		{"accept dry run", []string{"proposal", "accept", "--all", "-p", "shop", "--dry-run", "-o", "json"},
			"GET /api/cli/proposals", `"dry_run": true`},
		{"reject", []string{"proposal", "reject", "database:main", "-p", "shop"},
			"GET /api/cli/proposals,POST /api/cli/proposals/decisions", "Rejected 1 change"},
		{"place", []string{"proposal", "place", "-p", "shop", "--account", "prod-hz", "--region", "fsn1", "-o", "json"},
			"GET /api/cli/proposals,GET /api/cli/cloud-identities,POST /api/cli/proposals/placement", `"kind": "proposal"`},
		{"place dry run", []string{"proposal", "place", "-p", "shop", "--account", "i-2", "--region", "fsn1", "--dry-run"},
			"GET /api/cli/proposals,GET /api/cli/cloud-identities", "Would place the proposal on prod-hz in fsn1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			run, calls := proposalEnv(t)
			var exited bool
			var code int
			stdout, stderr := captureStreams(t, func() {
				exited, code, _ = connInvoke(t, run, tc.args...)
			})
			if exited {
				t.Fatalf("unexpected exit %d: %s", code, stderr)
			}
			if got := strings.Join(*calls, ","); got != tc.calls {
				t.Errorf("calls = %s, want %s", got, tc.calls)
			}
			if !strings.Contains(stdout, tc.out) {
				t.Errorf("stdout = %q, want %q in it", stdout, tc.out)
			}
		})
	}
}

func TestProposalCmd_SignedOutAndNoProjectAreRefusedBeforeAnyRequest(t *testing.T) {
	for _, verb := range [][]string{{"proposal", "show"}, {"proposal", "accept", "--all"}, {"proposal", "reject", "--all"}, {"proposal", "place"}} {
		t.Run(strings.Join(verb, " ")+" without --project", func(t *testing.T) {
			run, calls := proposalEnv(t)
			var exited bool
			var code int
			captureStreams(t, func() {
				exited, code, _ = connInvoke(t, run, append(verb, "--no-input")...)
			})
			if !exited || code != clierr.ExitInputRequired || len(*calls) != 0 {
				t.Errorf("exited=%v code=%d calls=%v", exited, code, *calls)
			}
		})
		t.Run(strings.Join(verb, " ")+" signed out", func(t *testing.T) {
			run, calls := proposalEnv(t)
			isolatedHome(t)
			var exited bool
			_, stderr := captureStreams(t, func() {
				exited, _, _ = connInvoke(t, run, append(verb, "-p", "shop", "--no-input")...)
			})
			if !exited || !strings.Contains(stderr, "alethia login") || len(*calls) != 0 {
				t.Errorf("exited=%v calls=%v stderr=%q", exited, *calls, stderr)
			}
		})
	}
}

// ── renderers and refusals ──────────────────────────────────────────────────────────────────

func TestProposalShow_RendersEveryState(t *testing.T) {
	cases := []struct {
		view *api.Proposal
		want string
	}{
		{&api.Proposal{State: api.ProposalStateScanning, PendingScans: intPtr(2)}, "still running (2 to finish)"},
		{&api.Proposal{State: api.ProposalStateScanning}, "still running (0 to finish)"},
		{&api.Proposal{State: api.ProposalStateFailed, Failure: strPtr("The scan broke.")}, "The scan broke."},
		{&api.Proposal{State: api.ProposalStateFailed}, "The scan did not finish."},
		{&api.Proposal{State: api.ProposalStateReady, Changes: []api.ProposalChange{{Key: "network", Decision: "accepted"}}},
			"not placed on a cloud account yet"},
	}
	for _, tc := range cases {
		var buf bytes.Buffer
		if err := runProposalShow(&fakeProposals{view: tc.view}, testPrinter(&buf, "table"), "shop"); err != nil {
			t.Fatalf("show: %v", err)
		}
		if !strings.Contains(buf.String(), tc.want) {
			t.Errorf("want %q in %q", tc.want, buf.String())
		}
		if tc.view.State == api.ProposalStateReady && strings.Contains(buf.String(), "proposal accept") {
			t.Errorf("a proposal with nothing undecided must not suggest accepting: %q", buf.String())
		}
	}
}

func TestProposalShow_CSVIsPlainNumbersAndFailuresAreErrors(t *testing.T) {
	var buf bytes.Buffer
	if err := runProposalShow(&fakeProposals{view: readyProposal()}, testPrinter(&buf, "csv"), "shop"); err != nil {
		t.Fatalf("csv: %v", err)
	}
	if !strings.Contains(buf.String(), "database:main,CREATE,pending,0.9,1/2,12.50") || !strings.Contains(buf.String(), "cache:sessions,CREATE,pending,0.7,1/1,") {
		t.Errorf("csv = %q", buf.String())
	}
	if err := runProposalShow(&fakeProposals{readErr: errors.New("boom")}, testPrinter(io.Discard, "table"), "shop"); err == nil {
		t.Error("a failed read must be an error")
	}
	if err := runProposalShow(&fakeProposals{}, testPrinter(io.Discard, "table"), "shop"); err == nil {
		t.Error("an empty answer must be an error")
	}
}

func TestProposalDecide_EveryRefusalBranch(t *testing.T) {
	pick := func(keys []string, err error) proposalKeyPicker {
		return func([]api.ProposalChange, string) ([]string, error) { return keys, err }
	}
	allDecided := readyProposal()
	for i := range allDecided.Changes {
		allDecided.Changes[i].Decision = "accepted"
	}
	cases := []struct {
		name string
		f    *fakeProposals
		in   proposalDecideInput
	}{
		{"read fails", &fakeProposals{readErr: errors.New("boom")}, proposalDecideInput{Keys: []string{"a"}}},
		{"empty read", &fakeProposals{}, proposalDecideInput{Keys: []string{"a"}}},
		{"all, nothing undecided", &fakeProposals{view: allDecided}, proposalDecideInput{All: true}},
		{"asked, nothing undecided", &fakeProposals{view: allDecided}, proposalDecideInput{Pick: pick(nil, nil)}},
		{"asked, nothing chosen", &fakeProposals{view: readyProposal()}, proposalDecideInput{Pick: pick([]string{}, nil)}},
		{"asked, dismissed", &fakeProposals{view: readyProposal()}, proposalDecideInput{Pick: pick(nil, huh.ErrUserAborted)}},
		{"empty decision answer", &fakeProposals{view: readyProposal()}, proposalDecideInput{Keys: []string{"network"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.in.Project, tc.in.Decision = "shop", "accepted"
			if err := runProposalDecide(tc.f, testPrinter(io.Discard, "table"), tc.in); err == nil {
				t.Error("want a refusal")
			}
		})
	}
}

func TestProposalDecide_SaysWhatWasTakenBack(t *testing.T) {
	f := &fakeProposals{view: readyProposal(), decided: &api.ProposalDecisionResult{
		ProposalID: "pr-1", Revision: 5, Unstaged: []string{"network", "database:main"},
	}}
	var buf bytes.Buffer
	in := proposalDecideInput{Project: "shop", Keys: []string{"network", "database:main"}, Decision: "rejected"}
	if err := runProposalDecide(f, testPrinter(&buf, "table"), in); err != nil {
		t.Fatalf("reject: %v", err)
	}
	for _, want := range []string{"Rejected 2 changes", "Took 2 back out of the staged changes"} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("want %q in %q", want, buf.String())
		}
	}
	if strings.Contains(buf.String(), "Staged") {
		t.Errorf("nothing was staged: %q", buf.String())
	}
}

func TestProposalPlace_EveryRefusalBranch(t *testing.T) {
	accounts := []api.CloudIdentity{{ID: "i-1", Provider: "aws", Label: "dup"}, {ID: "i-2", Provider: "aws", Label: "dup"}}
	region := func(r string, err error) func(string) (string, error) {
		return func(string) (string, error) { return r, err }
	}
	pickAccount := func(id string, err error) func([]api.CloudIdentity) (string, error) {
		return func([]api.CloudIdentity) (string, error) { return id, err }
	}
	cases := []struct {
		name string
		f    *fakeProposals
		in   proposalPlaceInput
	}{
		{"read fails", &fakeProposals{readErr: errors.New("boom")}, proposalPlaceInput{}},
		{"empty read", &fakeProposals{}, proposalPlaceInput{}},
		{"not ready", &fakeProposals{view: &api.Proposal{State: api.ProposalStateFailed}}, proposalPlaceInput{}},
		{"no accounts at all", &fakeProposals{view: readyProposal()}, proposalPlaceInput{}},
		{"account picker dismissed", &fakeProposals{view: readyProposal(), accounts: accounts}, proposalPlaceInput{PickAccount: pickAccount("", huh.ErrUserAborted)}},
		{"ambiguous label", &fakeProposals{view: readyProposal(), accounts: accounts}, proposalPlaceInput{Account: "dup", Region: "r"}},
		{"region dismissed", &fakeProposals{view: readyProposal(), accounts: accounts}, proposalPlaceInput{Account: "i-1", AskRegion: region("", huh.ErrUserAborted)}},
		{"region left empty", &fakeProposals{view: readyProposal(), accounts: accounts}, proposalPlaceInput{Account: "i-1", AskRegion: region("", nil)}},
		{"empty placement answer", &fakeProposals{view: readyProposal(), accounts: accounts}, proposalPlaceInput{Account: "i-1", Region: "r"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.in.Project = "shop"
			if err := runProposalPlace(tc.f, tc.f, testPrinter(io.Discard, "table"), tc.in); err == nil {
				t.Error("want a refusal")
			}
		})
	}
	t.Run("the account list fails", func(t *testing.T) {
		f := &failingAccounts{}
		if err := runProposalPlace(&fakeProposals{view: readyProposal()}, f, testPrinter(io.Discard, "table"), proposalPlaceInput{Project: "shop"}); err == nil {
			t.Error("want the list's error")
		}
	})
	t.Run("the placement is refused", func(t *testing.T) {
		f := &fakeProposals{view: readyProposal(), accounts: accounts, placeErr: errors.New("nope")}
		if err := runProposalPlace(f, f, testPrinter(io.Discard, "table"), proposalPlaceInput{Project: "shop", Account: "i-1", Region: "r"}); err == nil {
			t.Error("want the placement's error")
		}
	})
	t.Run("picked by the form", func(t *testing.T) {
		f := &fakeProposals{view: readyProposal(), accounts: accounts, placed: readyProposal()}
		in := proposalPlaceInput{Project: "shop", PickAccount: pickAccount("i-2", nil), Region: "r"}
		if err := runProposalPlace(f, f, testPrinter(io.Discard, "table"), in); err != nil || f.gotPlace.IdentityID != "i-2" {
			t.Errorf("err=%v placed=%+v", err, f.gotPlace)
		}
	})
}

// failingAccounts is an account list that cannot be read.
type failingAccounts struct{}

func (failingAccounts) GetCloudIdentities() ([]api.CloudIdentity, error) {
	return nil, errors.New("offline")
}

// ── the forms ───────────────────────────────────────────────────────────────────────────────

// atATerminal makes prompting possible and stands in for the form, which runs `form`.
func atATerminal(t *testing.T, form func(...*huh.Group) error) {
	t.Helper()
	prevIn, prevOut, prevForm, prevNoInput := stdinIsTTY, interactiveOutIsTTY, runHuhForm, noInputMode
	stdinIsTTY = func() bool { return true }
	interactiveOutIsTTY = func() bool { return true }
	noInputMode = false
	runHuhForm = form
	t.Cleanup(func() {
		stdinIsTTY, interactiveOutIsTTY, runHuhForm, noInputMode = prevIn, prevOut, prevForm, prevNoInput
	})
}

func TestProposalForms_AskAtATerminalAndRefuseWithNobodyToAsk(t *testing.T) {
	asked := 0
	atATerminal(t, func(...*huh.Group) error { asked++; return nil })
	keys, err := promptProposalKeys(readyProposal().Changes[:2], "accepted")
	if err != nil || strings.Join(keys, ",") != "database:main,cache:sessions" {
		t.Errorf("keys=%v err=%v; every change starts selected", keys, err)
	}
	id, err := promptProposalAccount([]api.CloudIdentity{{ID: "i-1", Provider: "aws", Label: "dev"}})
	if err != nil || id != "i-1" {
		t.Errorf("account=%q err=%v; the select binds its first option", id, err)
	}
	if r, err := promptProposalRegion("aws"); err != nil || r != "" {
		t.Errorf("region=%q err=%v", r, err)
	}
	if asked != 3 {
		t.Errorf("forms opened = %d, want 3", asked)
	}

	noInputMode = true
	if _, err := promptProposalKeys(nil, "accepted"); !errors.Is(err, errNoInput) {
		t.Errorf("keys: err = %v", err)
	}
	if _, err := promptProposalAccount(nil); !errors.Is(err, errNoInput) {
		t.Errorf("account: err = %v", err)
	}
	if _, err := promptProposalRegion("aws"); !errors.Is(err, errNoInput) {
		t.Errorf("region: err = %v", err)
	}
}

func TestResolveProposalAccount_ByIDThenByLabel(t *testing.T) {
	accounts := []api.CloudIdentity{{ID: "i-1", Label: "dev"}, {ID: "dev", Label: "other"}}
	if a, err := resolveProposalAccount(accounts, "dev"); err != nil || a.ID != "dev" {
		t.Errorf("an id wins over a label: %+v %v", a, err)
	}
	if a, err := resolveProposalAccount(accounts, "other"); err != nil || a.ID != "dev" {
		t.Errorf("by label: %+v %v", a, err)
	}
}
