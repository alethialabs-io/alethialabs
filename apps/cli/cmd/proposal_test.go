// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// `alethia proposal show|accept|reject|place` (#8730): a repository proposal read and decided from
// the terminal, through the console's own decision path.

// fakeProposals answers the proposal calls from fixed values and records what was sent.
type fakeProposals struct {
	view       *api.Proposal
	readErr    error
	decided    *api.ProposalDecisionResult
	decideErr  error
	placed     *api.Proposal
	placeErr   error
	accounts   []api.CloudIdentity
	gotDecide  *api.ProposalDecisionRequest
	gotPlace   *api.ProposalPlacementRequest
	decideHits int
}

func (f *fakeProposals) GetProjectProposal(string) (*api.Proposal, error) { return f.view, f.readErr }

func (f *fakeProposals) DecideProposal(req api.ProposalDecisionRequest) (*api.ProposalDecisionResult, error) {
	f.decideHits++
	f.gotDecide = &req
	return f.decided, f.decideErr
}

func (f *fakeProposals) PlaceProposal(req api.ProposalPlacementRequest) (*api.Proposal, error) {
	f.gotPlace = &req
	return f.placed, f.placeErr
}

func (f *fakeProposals) GetCloudIdentities() ([]api.CloudIdentity, error) { return f.accounts, nil }

func intPtr(v int) *int           { return &v }
func floatPtr(v float64) *float64 { return &v }

// readyProposal is a placed proposal at revision 4 with one decided and two undecided changes.
func readyProposal() *api.Proposal {
	return &api.Proposal{
		ProjectID: "p-1", State: api.ProposalStateReady, ProposalID: strPtr("pr-1"), Origin: strPtr("scan"),
		Revision:  intPtr(4),
		Placement: &api.ProposalPlacement{IdentityID: "i-1", Provider: "aws", Region: "eu-west-1"},
		Changes: []api.ProposalChange{
			{Key: "database:main", Op: "CREATE", ComponentType: "database", Decision: "pending", Confidence: 0.9, MonthlyCost: floatPtr(12.5), Reasons: 2, VerifiedReasons: 1},
			{Key: "cache:sessions", Op: "CREATE", ComponentType: "cache", Decision: "pending", Confidence: 0.7, Reasons: 1, VerifiedReasons: 1},
			{Key: "network", Op: "CREATE", ComponentType: "network", Decision: "accepted", Confidence: 1},
		},
	}
}

// noPick is a key picker that must not be reached.
func noPick(t *testing.T) proposalKeyPicker {
	return func([]api.ProposalChange, string) ([]string, error) {
		t.Fatal("the picker must not open when the keys are known")
		return nil, nil
	}
}

func TestProposalShow_PrintsEachChangeForAPersonAndTheWholeViewForAMachine(t *testing.T) {
	f := &fakeProposals{view: readyProposal()}
	var buf bytes.Buffer
	if err := runProposalShow(f, testPrinter(&buf, "table"), "shop"); err != nil {
		t.Fatalf("table: %v", err)
	}
	for _, want := range []string{"revision 4", "aws, eu-west-1", "database:main", "90%", "1 of 2 found", "$12.50", "alethia proposal accept"} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("want %q in %q", want, buf.String())
		}
	}
	buf.Reset()
	if err := runProposalShow(f, testPrinter(&buf, "json"), "shop"); err != nil {
		t.Fatalf("json: %v", err)
	}
	var doc api.Proposal
	if err := json.Unmarshal(buf.Bytes(), &doc); err != nil || doc.Revision == nil || *doc.Revision != 4 || len(doc.Changes) != 3 {
		t.Errorf("json = %s (%v)", buf.String(), err)
	}
}

func TestProposalShow_SaysWhenThereIsNoProposal(t *testing.T) {
	f := &fakeProposals{view: &api.Proposal{ProjectID: "p-1", State: api.ProposalStateNone}}
	var buf bytes.Buffer
	if err := runProposalShow(f, testPrinter(&buf, "table"), "shop"); err != nil {
		t.Fatalf("show: %v", err)
	}
	if !strings.Contains(buf.String(), "No proposal is open") {
		t.Errorf("got %q", buf.String())
	}
}

func TestProposalAccept_DecidesTheNamedKeysAtTheRevisionItRead(t *testing.T) {
	f := &fakeProposals{view: readyProposal(), decided: &api.ProposalDecisionResult{
		ProjectID: "p-1", ProposalID: "pr-1", Revision: 5, EnvironmentID: strPtr("e-1"), Staged: []string{"database:main"}, Unstaged: []string{},
	}}
	var buf bytes.Buffer
	in := proposalDecideInput{Project: "shop", Keys: []string{"database:main"}, Env: "staging", Decision: "accepted", Pick: noPick(t)}
	if err := runProposalDecide(f, testPrinter(&buf, "table"), in); err != nil {
		t.Fatalf("accept: %v", err)
	}
	got := f.gotDecide
	if got == nil || got.Project != "shop" || got.Revision != 4 || got.Environment != "staging" {
		t.Fatalf("request = %+v", got)
	}
	if len(got.Decisions) != 1 || got.Decisions[0].Key != "database:main" || got.Decisions[0].Decision != "accepted" {
		t.Errorf("decisions = %+v", got.Decisions)
	}
	for _, want := range []string{"Accepted 1 change: database:main", "Staged 1, nothing applied", "alethia changes open-pr --project shop"} {
		if !strings.Contains(buf.String(), want) {
			t.Errorf("want %q in %q", want, buf.String())
		}
	}
}

func TestProposalReject_AllDecidesOnlyTheUndecidedChanges(t *testing.T) {
	f := &fakeProposals{view: readyProposal(), decided: &api.ProposalDecisionResult{ProposalID: "pr-1", Revision: 5}}
	in := proposalDecideInput{Project: "shop", All: true, Decision: "rejected", Pick: noPick(t)}
	var buf bytes.Buffer
	if err := runProposalDecide(f, testPrinter(&buf, "json"), in); err != nil {
		t.Fatalf("reject: %v", err)
	}
	var keys []string
	for _, d := range f.gotDecide.Decisions {
		if d.Decision != "rejected" {
			t.Errorf("decision = %+v", d)
		}
		keys = append(keys, d.Key)
	}
	if strings.Join(keys, ",") != "database:main,cache:sessions" {
		t.Errorf("keys = %v; the accepted network change must not be rejected by --all", keys)
	}
	var doc MutationResult
	if err := json.Unmarshal(buf.Bytes(), &doc); err != nil || doc.Kind != proposalKind || doc.ID != "pr-1" || doc.Action != ResultUpdated {
		t.Errorf("result = %s (%v)", buf.String(), err)
	}
}

func TestProposalAccept_WithNoKeysAsksAndWithNobodyToAskNamesWhatToPass(t *testing.T) {
	f := &fakeProposals{view: readyProposal(), decided: &api.ProposalDecisionResult{ProposalID: "pr-1", Revision: 5}}
	var offered []string
	asked := func(changes []api.ProposalChange, _ string) ([]string, error) {
		for _, c := range changes {
			offered = append(offered, c.Key)
		}
		return []string{"cache:sessions"}, nil
	}
	in := proposalDecideInput{Project: "shop", Decision: "accepted", Pick: asked}
	if err := runProposalDecide(f, testPrinter(&bytes.Buffer{}, "table"), in); err != nil {
		t.Fatalf("accept: %v", err)
	}
	if strings.Join(offered, ",") != "database:main,cache:sessions" {
		t.Errorf("offered %v; only undecided changes may be offered", offered)
	}
	if f.gotDecide.Decisions[0].Key != "cache:sessions" {
		t.Errorf("decided %+v", f.gotDecide.Decisions)
	}

	f.decideHits = 0
	in.Pick = func([]api.ProposalChange, string) ([]string, error) { return nil, errNoInput }
	err := runProposalDecide(f, testPrinter(&bytes.Buffer{}, "table"), in)
	if clierr.From(err).Code != clierr.CodeInputRequired || f.decideHits != 0 {
		t.Errorf("err = %v, hits = %d; want input_required and nothing sent", err, f.decideHits)
	}
}

func TestProposalAccept_RefusesKeysWithAllAndAProposalThatIsNotReady(t *testing.T) {
	f := &fakeProposals{view: readyProposal()}
	err := runProposalDecide(f, testPrinter(&bytes.Buffer{}, "table"),
		proposalDecideInput{Project: "shop", Keys: []string{"network"}, All: true, Decision: "accepted", Pick: noPick(t)})
	if clierr.From(err).Code != clierr.CodeInvalidUsage {
		t.Errorf("keys with --all: err = %v", err)
	}
	f.view = &api.Proposal{ProjectID: "p-1", State: api.ProposalStateScanning, PendingScans: intPtr(1)}
	err = runProposalDecide(f, testPrinter(&bytes.Buffer{}, "table"),
		proposalDecideInput{Project: "shop", All: true, Decision: "accepted", Pick: noPick(t)})
	if clierr.From(err).Code != clierr.CodeConflict || f.decideHits != 0 {
		t.Errorf("scanning: err = %v, hits = %d", err, f.decideHits)
	}
}

func TestProposalAccept_AServerRefusalKeepsItsCode(t *testing.T) {
	f := &fakeProposals{view: readyProposal(), decideErr: &api.APIError{
		StatusCode: http.StatusConflict, Code: "stale_revision", Message: "The proposal changed since you read it.",
	}}
	err := runProposalDecide(f, testPrinter(&bytes.Buffer{}, "table"),
		proposalDecideInput{Project: "shop", Keys: []string{"database:main"}, Decision: "accepted", Pick: noPick(t)})
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) || apiErr.Code != "stale_revision" {
		t.Errorf("err = %v; want the stale_revision refusal kept", err)
	}
}

func TestProposalAccept_DryRunSendsNothing(t *testing.T) {
	f := &fakeProposals{view: readyProposal()}
	var buf bytes.Buffer
	err := runProposalDecide(f, testPrinter(&buf, "table"),
		proposalDecideInput{Project: "shop", All: true, Decision: "accepted", DryRun: true, Pick: noPick(t)})
	if err != nil || f.decideHits != 0 {
		t.Fatalf("err = %v, hits = %d", err, f.decideHits)
	}
	if !strings.Contains(buf.String(), "Would accept database:main, cache:sessions") {
		t.Errorf("got %q", buf.String())
	}
}

func TestProposalPlace_ResolvesTheAccountByLabelAndAsksForTheRegion(t *testing.T) {
	f := &fakeProposals{
		view:     readyProposal(),
		placed:   readyProposal(),
		accounts: []api.CloudIdentity{{ID: "i-1", Provider: "aws", Label: "dev-aws"}, {ID: "i-2", Provider: "hetzner", Label: "prod-hz"}},
	}
	var askedFor string
	in := proposalPlaceInput{
		Project: "shop", Account: "prod-hz",
		PickAccount: func([]api.CloudIdentity) (string, error) { t.Fatal("the account was named"); return "", nil },
		AskRegion:   func(provider string) (string, error) { askedFor = provider; return "fsn1", nil },
	}
	var buf bytes.Buffer
	if err := runProposalPlace(f, f, testPrinter(&buf, "table"), in); err != nil {
		t.Fatalf("place: %v", err)
	}
	if askedFor != "hetzner" {
		t.Errorf("region asked for %q", askedFor)
	}
	if f.gotPlace == nil || *f.gotPlace != (api.ProposalPlacementRequest{Project: "shop", Revision: 4, IdentityID: "i-2", Region: "fsn1"}) {
		t.Errorf("request = %+v", f.gotPlace)
	}
	if !strings.Contains(buf.String(), "Placed the proposal on prod-hz in fsn1") {
		t.Errorf("got %q", buf.String())
	}
}

func TestProposalPlace_AnUnknownAccountIsNotFoundAndNothingIsSent(t *testing.T) {
	f := &fakeProposals{view: readyProposal(), accounts: []api.CloudIdentity{{ID: "i-1", Provider: "aws", Label: "dev-aws"}}}
	in := proposalPlaceInput{Project: "shop", Account: "nope", Region: "eu-west-1"}
	err := runProposalPlace(f, f, testPrinter(&bytes.Buffer{}, "table"), in)
	if clierr.From(err).Code != clierr.CodeNotFound || f.gotPlace != nil {
		t.Errorf("err = %v, sent = %+v", err, f.gotPlace)
	}
}
