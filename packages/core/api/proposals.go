// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// ProposalDecider is who took a change's decision: the person, the credential they acted through
// ("session", "cli_session", "service_token", "agent_oauth", "agent_in_app"), the agent's OAuth
// client when an agent decided, and whether a CLI request was made for a local agent.
type ProposalDecider struct {
	UserID          string  `json:"user_id"`
	Credential      string  `json:"credential"`
	ClientID        *string `json:"client_id"`
	OnBehalfOfAgent bool    `json:"on_behalf_of_agent"`
	DecidedAt       string  `json:"decided_at"`
}

// ProposalChange is one change a repository proposal suggests (mirrors cliProposalChangeWire in
// apps/console/lib/validations/cli-proposals.ts). Key names it in a decision; Decision is "pending",
// "accepted", "edited" or "rejected". MonthlyCost is nil while the proposal is not placed.
type ProposalChange struct {
	Key             string           `json:"key"`
	Op              string           `json:"op"`
	ComponentType   string           `json:"component_type"`
	Decision        string           `json:"decision"`
	Confidence      float64          `json:"confidence"`
	MonthlyCost     *float64         `json:"monthly_cost"`
	CostBasis       *string          `json:"cost_basis"`
	Reasons         int              `json:"reasons"`
	VerifiedReasons int              `json:"verified_reasons"`
	Payload         map[string]any   `json:"payload"`
	DecidedBy       *ProposalDecider `json:"decided_by"`
}

// ProposalPlacement is the cloud account and region a proposal is priced on.
type ProposalPlacement struct {
	IdentityID string `json:"identity_id"`
	Provider   string `json:"provider"`
	Region     string `json:"region"`
}

// Proposal is the proposal open on a project (mirrors cliProposalResponse). State is "none",
// "scanning", "failed" or "ready"; a ready one has a Revision, which a decision names.
type Proposal struct {
	ProjectID    string             `json:"project_id"`
	State        string             `json:"state"`
	ProposalID   *string            `json:"proposal_id"`
	Origin       *string            `json:"origin"`
	PendingScans *int               `json:"pending_scans"`
	Failure      *string            `json:"failure"`
	Revision     *int               `json:"revision"`
	Placement    *ProposalPlacement `json:"placement"`
	Changes      []ProposalChange   `json:"changes"`
}

// The states a proposal is read in.
const (
	ProposalStateNone     = "none"
	ProposalStateScanning = "scanning"
	ProposalStateFailed   = "failed"
	ProposalStateReady    = "ready"
)

// ProposalDecision is one decision in a request: Decision is "accepted" or "rejected" ("edited"
// carries a Payload).
type ProposalDecision struct {
	Key      string         `json:"key"`
	Decision string         `json:"decision"`
	Payload  map[string]any `json:"payload,omitempty"`
}

// ProposalDecisionRequest decides changes of the proposal open on Project at Revision, all or none.
// Environment is where the accepted changes are staged; the project's default when empty.
type ProposalDecisionRequest struct {
	Project     string             `json:"project"`
	Revision    int                `json:"revision"`
	Decisions   []ProposalDecision `json:"decisions"`
	Environment string             `json:"environment,omitempty"`
}

// ProposalDecisionResult is what a decision came to (mirrors cliProposalDecisionResponse): the
// proposal at its new Revision, the environment the accepted changes were staged in, and the keys
// this call Staged and Unstaged. Nothing is applied.
type ProposalDecisionResult struct {
	ProjectID     string           `json:"project_id"`
	ProposalID    string           `json:"proposal_id"`
	Revision      int              `json:"revision"`
	EnvironmentID *string          `json:"environment_id"`
	Staged        []string         `json:"staged"`
	Unstaged      []string         `json:"unstaged"`
	Changes       []ProposalChange `json:"changes"`
}

// ProposalPlacementRequest places the proposal open on Project, read at Revision, on a cloud account
// (IdentityID) and Region.
type ProposalPlacementRequest struct {
	Project    string `json:"project"`
	Revision   int    `json:"revision"`
	IdentityID string `json:"identity_id"`
	Region     string `json:"region"`
}

// GetProjectProposal reads the proposal open on a project (name or id). A project with no open
// proposal answers State "none".
func (c *Client) GetProjectProposal(project string) (*Proposal, error) {
	endpoint := fmt.Sprintf("%s/cli/proposals?project=%s", c.baseURL, url.QueryEscape(project))
	var resp Proposal
	if err := c.doGet(endpoint, &resp); err != nil {
		return nil, fmt.Errorf("failed to read the proposal: %w", err)
	}
	return &resp, nil
}

// DecideProposal records decisions on the proposal open on a project and stages the accepted
// changes. A refusal (a stale revision, an unknown change) is an *APIError whose Code names it.
func (c *Client) DecideProposal(req ProposalDecisionRequest) (*ProposalDecisionResult, error) {
	var resp ProposalDecisionResult
	if err := c.doPost(c.baseURL+"/cli/proposals/decisions", req, &resp); err != nil {
		return nil, fmt.Errorf("failed to decide on the proposal: %w", err)
	}
	return &resp, nil
}

// PlaceProposal prices the proposal open on a project on another cloud account and region.
func (c *Client) PlaceProposal(req ProposalPlacementRequest) (*Proposal, error) {
	var resp Proposal
	if err := c.doPost(c.baseURL+"/cli/proposals/placement", req, &resp); err != nil {
		return nil, fmt.Errorf("failed to place the proposal: %w", err)
	}
	return &resp, nil
}
