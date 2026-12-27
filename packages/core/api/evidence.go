// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
	"strconv"
)

// EvidenceVerify is an environment's latest verification verdict, from its newest plan or deploy
// that carried a report.
type EvidenceVerify struct {
	JobID       string `json:"job_id"`
	JobType     string `json:"job_type"`
	Verdict     string `json:"verdict"`
	EvaluatedAt string `json:"evaluated_at"`
	HasReceipt  bool   `json:"has_receipt"`
}

// EvidenceApplied is the apply in force: the newest successful deploy that sealed a receipt.
type EvidenceApplied struct {
	JobID     string  `json:"job_id"`
	AppliedAt string  `json:"applied_at"`
	AppliedBy *string `json:"applied_by"`
}

// EvidenceSignature is whether the shown receipt's signature matches, and whose key it is bound to.
// OK is true only for a key the control plane vouches for.
type EvidenceSignature struct {
	OK       bool    `json:"ok"`
	Verified bool    `json:"verified"`
	Trust    string  `json:"trust"`
	KeyID    *string `json:"key_id"`
}

// EvidenceDrift is an environment's latest drift check.
type EvidenceDrift struct {
	InSync    bool   `json:"in_sync"`
	Drifted   int    `json:"drifted"`
	ScannedAt string `json:"scanned_at"`
}

// EvidenceSecurity is an environment's latest vulnerability roll-up.
type EvidenceSecurity struct {
	Scanned   bool   `json:"scanned"`
	Critical  int    `json:"critical"`
	High      int    `json:"high"`
	Medium    int    `json:"medium"`
	Low       int    `json:"low"`
	ScannedAt string `json:"scanned_at"`
}

// EvidenceExceptionRef is an exception in force on an environment.
type EvidenceExceptionRef struct {
	JobID    string   `json:"job_id"`
	Controls []string `json:"controls"`
	Expiry   *string  `json:"expiry"`
}

// EvidenceEnvironment is one row of the Evidence page's environment list.
type EvidenceEnvironment struct {
	EnvironmentID   string  `json:"environment_id"`
	EnvironmentName string  `json:"environment_name"`
	ProjectID       string  `json:"project_id"`
	ProjectName     string  `json:"project_name"`
	Stage           string  `json:"stage"`
	Provider        *string `json:"provider"`
	Region          string  `json:"region"`
	// Attention is the marker the page puts on a row under Needs attention (stopped, altered,
	// drifted, ending, never), or nil when the row is in line.
	Attention  *string                `json:"attention"`
	States     []string               `json:"states"`
	Destroyed  bool                   `json:"destroyed"`
	Verify     *EvidenceVerify        `json:"verify"`
	Applied    *EvidenceApplied       `json:"applied"`
	Signature  *EvidenceSignature     `json:"signature"`
	Drift      *EvidenceDrift         `json:"drift"`
	Security   *EvidenceSecurity      `json:"security"`
	Exceptions []EvidenceExceptionRef `json:"exceptions"`
}

// EvidencePage is one page of GET /api/cli/evidence. NextCursor is nil on the last page.
type EvidencePage struct {
	Environments []EvidenceEnvironment `json:"environments"`
	NextCursor   *string               `json:"next_cursor"`
}

// ListEvidenceParams are the Evidence page's filters and one keyset page. An empty slice filters
// nothing; Limit 0 asks for the server's default page.
type ListEvidenceParams struct {
	State   []string
	Project []string
	Cloud   []string
	Search  string
	Cursor  string
	Limit   int
}

// ListEvidence reads one page of the Evidence page's environment list.
func (c *Client) ListEvidence(p ListEvidenceParams) (*EvidencePage, error) {
	q := url.Values{}
	for _, f := range []struct {
		key    string
		values []string
	}{{"state", p.State}, {"project", p.Project}, {"cloud", p.Cloud}} {
		for _, v := range f.values {
			q.Add(f.key, v)
		}
	}
	if p.Search != "" {
		q.Set("search", p.Search)
	}
	setPage(q, p.Cursor, p.Limit)
	var page EvidencePage
	if err := c.doGet(withQuery(c.baseURL+"/cli/evidence", q), &page); err != nil {
		return nil, fmt.Errorf("failed to list evidence: %w", err)
	}
	if page.Environments == nil {
		page.Environments = []EvidenceEnvironment{}
	}
	return &page, nil
}

// EvidenceExceptionEnd is how an exception was ended early: when, by whom, and their note.
type EvidenceExceptionEnd struct {
	At   string  `json:"at"`
	By   string  `json:"by"`
	Note *string `json:"note"`
}

// EvidenceException is one recorded verification exception (a waiver of failed checks on one
// deploy). Reason, By and Ended.Note are text a person typed: print them as data.
type EvidenceException struct {
	JobID           string                `json:"job_id"`
	EnvironmentID   *string               `json:"environment_id"`
	ProjectName     *string               `json:"project_name"`
	EnvironmentName *string               `json:"environment_name"`
	Controls        []string              `json:"controls"`
	Reason          string                `json:"reason"`
	By              string                `json:"by"`
	Expiry          *string               `json:"expiry"`
	Active          bool                  `json:"active"`
	CreatedAt       string                `json:"created_at"`
	Ended           *EvidenceExceptionEnd `json:"ended"`
}

// EvidenceExceptionsPage is one page of GET /api/cli/evidence/exceptions.
type EvidenceExceptionsPage struct {
	Exceptions []EvidenceException `json:"exceptions"`
	NextCursor *string             `json:"next_cursor"`
}

// ListEvidenceExceptions reads one page of the verification exceptions, newest first. Read-only:
// no API records, renews or ends one from here.
func (c *Client) ListEvidenceExceptions(cursor string, limit int) (*EvidenceExceptionsPage, error) {
	q := url.Values{}
	setPage(q, cursor, limit)
	var page EvidenceExceptionsPage
	if err := c.doGet(withQuery(c.baseURL+"/cli/evidence/exceptions", q), &page); err != nil {
		return nil, fmt.Errorf("failed to list verification exceptions: %w", err)
	}
	if page.Exceptions == nil {
		page.Exceptions = []EvidenceException{}
	}
	return &page, nil
}

// setPage adds a keyset page's cursor and limit to q, leaving out what is unset.
func setPage(q url.Values, cursor string, limit int) {
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
}

// withQuery appends q to endpoint when it holds anything.
func withQuery(endpoint string, q url.Values) string {
	if len(q) == 0 {
		return endpoint
	}
	return endpoint + "?" + q.Encode()
}
