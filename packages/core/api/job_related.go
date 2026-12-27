// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// RelatedJob is one job in a job's plan → deploy → drift-check chain.
type RelatedJob struct {
	ID          string `json:"id"`
	JobType     string `json:"job_type"`
	Status      string `json:"status"`
	DestroyPlan bool   `json:"destroy_plan"`
	CreatedAt   string `json:"created_at"`
}

// DesignSince is how many design writes the job's environment took after the job was queued — what a
// re-plan would pick up — and when the newest was.
type DesignSince struct {
	Writes int     `json:"writes"`
	LastAt *string `json:"last_at"`
}

// JobRelated is what the Jobs page's Details tab reads about a job's neighbours.
type JobRelated struct {
	// TypicalSeconds is the median duration of recent successful runs like this one, or nil when
	// there are too few (TypicalRuns says how many there were).
	TypicalSeconds *float64 `json:"typical_seconds"`
	TypicalRuns    int      `json:"typical_runs"`
	// RerunOf is the job this one re-ran; RerunAs the newest job that re-ran this one.
	RerunOf *string `json:"rerun_of"`
	RerunAs *string `json:"rerun_as"`
	// Chain is plan → deploy → drift checks, oldest first; the job is one of them when it belongs.
	Chain       []RelatedJob `json:"chain"`
	DesignSince *DesignSince `json:"design_since"`
}

// JobApproval is the approval request a job carries: the newest one a succeeded plan was asked for,
// or the one a deploy or destroy consumed.
type JobApproval struct {
	ID            string  `json:"id"`
	PlanJobID     *string `json:"plan_job_id"`
	PlanSHA256    string  `json:"plan_sha256"`
	Operation     string  `json:"operation"`
	Status        string  `json:"status"`
	RequestedAt   string  `json:"requested_at"`
	ExpiresAt     string  `json:"expires_at"`
	DecidedAt     *string `json:"decided_at"`
	ConsumedJobID *string `json:"consumed_job_id"`
}

// JobConnections is GET /api/cli/jobs/{id}/related: the job's related jobs and its approval request
// (nil when it has none).
type JobConnections struct {
	Related  JobRelated   `json:"related"`
	Approval *JobApproval `json:"approval"`
}

// GetJobRelated reads what surrounds job jobID. Read-only: no approval is decided through it.
func (c *Client) GetJobRelated(jobID string) (*JobConnections, error) {
	endpoint := fmt.Sprintf("%s/cli/jobs/%s/related", c.baseURL, url.PathEscape(jobID))
	var out JobConnections
	if err := c.doGet(endpoint, &out); err != nil {
		return nil, fmt.Errorf("failed to get the jobs related to %s: %w", jobID, err)
	}
	return &out, nil
}
