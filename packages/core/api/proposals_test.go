// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"
)

func TestGetProjectProposal_ReadsByProjectName(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assertAuth(t, r)
		if r.Method != http.MethodGet || r.URL.Path != "/api/cli/proposals" || r.URL.Query().Get("project") != "my shop" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.String())
		}
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "state": "ready", "proposal_id": "pr-1", "origin": "scan", "pending_scans": nil,
			"failure": nil, "revision": 3, "placement": nil,
			"changes": []map[string]any{{"key": "database:main", "op": "CREATE", "component_type": "database",
				"decision": "pending", "confidence": 0.9, "monthly_cost": nil, "cost_basis": nil, "reasons": 2,
				"verified_reasons": 1, "payload": map[string]any{"name": "main"}, "decided_by": nil}},
		})
	}))
	got, err := client.GetProjectProposal("my shop")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.State != ProposalStateReady || got.Revision == nil || *got.Revision != 3 || len(got.Changes) != 1 {
		t.Errorf("unexpected answer: %+v", got)
	}
}

func TestDecideProposal_PostsTheDecisionsAndKeepsARefusalCode(t *testing.T) {
	var body ProposalDecisionRequest
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/cli/proposals/decisions" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(map[string]any{
			"error": "The proposal changed since you read it.", "code": "stale_revision", "hint": "Read it again.", "key": nil,
		})
	}))
	_, err := client.DecideProposal(ProposalDecisionRequest{
		Project: "shop", Revision: 2, Decisions: []ProposalDecision{{Key: "cache:sessions", Decision: "accepted"}},
	})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusConflict || apiErr.Code != "stale_revision" {
		t.Fatalf("expected the stale_revision refusal, got %v", err)
	}
	if body.Project != "shop" || body.Revision != 2 || len(body.Decisions) != 1 || body.Decisions[0].Key != "cache:sessions" {
		t.Errorf("unexpected body: %+v", body)
	}
	if body.Environment != "" {
		t.Errorf("an empty environment must be left out, got %q", body.Environment)
	}
}

func TestPlaceProposal_PostsThePlacement(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/cli/proposals/placement" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "state": "ready", "proposal_id": "pr-1", "origin": "scan", "pending_scans": nil,
			"failure": nil, "revision": 4, "placement": map[string]any{"identity_id": "i-1", "provider": "aws", "region": "eu-west-1"},
			"changes": []any{},
		})
	}))
	got, err := client.PlaceProposal(ProposalPlacementRequest{Project: "shop", Revision: 3, IdentityID: "i-1", Region: "eu-west-1"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Placement == nil || got.Placement.Region != "eu-west-1" {
		t.Errorf("unexpected answer: %+v", got)
	}
}

func TestContract_Proposal(t *testing.T) {
	var resp Proposal
	strictDecode(t, "proposal.json", &resp)
	assertNoExtraStructKeys(t, "proposal.json", resp)
}

func TestContract_ProposalDecision(t *testing.T) {
	var resp ProposalDecisionResult
	strictDecode(t, "proposal_decision.json", &resp)
	assertNoExtraStructKeys(t, "proposal_decision.json", resp)
}

func TestProposalCalls_DecodeASuccessAndWrapAFailure(t *testing.T) {
	ok := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"project_id": "p-1", "proposal_id": "pr-1", "revision": 5, "environment_id": "e-1",
			"staged": []string{"database:main"}, "unstaged": []string{}, "changes": []any{},
		})
	}))
	got, err := ok.DecideProposal(ProposalDecisionRequest{Project: "shop", Revision: 4, Decisions: []ProposalDecision{{Key: "database:main", Decision: "accepted"}}})
	if err != nil || got.Revision != 5 || len(got.Staged) != 1 || got.EnvironmentID == nil || *got.EnvironmentID != "e-1" {
		t.Fatalf("decide: %+v %v", got, err)
	}

	down := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]any{"error": "Project not found", "code": "not_found"})
	}))
	if _, err := down.GetProjectProposal("shop"); err == nil {
		t.Error("read: want an error")
	}
	if _, err := down.PlaceProposal(ProposalPlacementRequest{Project: "shop"}); err == nil {
		t.Error("place: want an error")
	}
}
