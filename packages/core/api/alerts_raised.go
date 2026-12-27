// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
)

// The alerts an organization's rules raised, read the way the console's Alerts page and the remote
// MCP read them (GET /api/cli/alerts/raised and /api/cli/alerts/raised/{id};
// apps/console/lib/queries/alerts-feed.ts). These reads never act on an alert: a person
// acknowledges, snoozes or resolves it in the console, at ConsolePath.

// The statuses an alert can be in (the alert_status enum).
const (
	AlertStatusOpen         = "open"
	AlertStatusAcknowledged = "acknowledged"
	AlertStatusSnoozed      = "snoozed"
	AlertStatusResolved     = "resolved"
)

// RaisedAlert is one alert as GET /api/cli/alerts/raised lists it. The project and environment are nil
// for an alert about the organization itself (a destination, a rule, usage).
type RaisedAlert struct {
	ID string `json:"id"`
	// Signal is the event key that raised it, such as system.deploy.failed.
	Signal   string `json:"signal"`
	Title    string `json:"title"`
	Severity string `json:"severity"`
	Status   string `json:"status"`
	// Subject is the condition the alert is about, such as env:<id>; one alert per rule and subject.
	Subject       string  `json:"subject"`
	Events        int     `json:"events"`
	ProjectID     *string `json:"project_id"`
	Project       *string `json:"project"`
	EnvironmentID *string `json:"environment_id"`
	Environment   *string `json:"environment"`
	FirstAt       string  `json:"first_at"`
	LastAt        string  `json:"last_at"`
	// AcknowledgedAt, SnoozedUntil and ResolvedAt are RFC 3339 instants, nil when not so.
	AcknowledgedAt *string `json:"acknowledged_at"`
	SnoozedUntil   *string `json:"snoozed_until"`
	ResolvedAt     *string `json:"resolved_at"`
	ResolvedReason *string `json:"resolved_reason"`
	// Summary is the one line the alert's latest event said, built by the control plane.
	Summary *string `json:"summary"`
	// ConsolePath is the console path where a person acts on the alert, relative to the origin.
	ConsolePath string `json:"console_path"`
}

// RaisedAlertsPage is one page of GET /api/cli/alerts/raised. NextCursor is nil on the last page.
type RaisedAlertsPage struct {
	Alerts     []RaisedAlert `json:"alerts"`
	NextCursor *string       `json:"next_cursor"`
}

// ListRaisedAlertsParams filter the alerts and choose one keyset page. An empty Status lists every
// status; Limit 0 asks for the server's default page (50, at most 100).
type ListRaisedAlertsParams struct {
	Status        []string
	ProjectID     string
	EnvironmentID string
	Cursor        string
	Limit         int
}

// raisedAlertsUnsupported is what the CLI says against a control plane that predates the raised-alert
// reads, which answers the routes with a plain 404 that carries no code.
const raisedAlertsUnsupported = "this control plane cannot list raised alerts: it is older than this CLI " +
	"(no /api/cli/alerts/raised). Upgrade the control plane, or open the Alerts page in the console"

// raisedAlertsMissing reports whether err is a control plane without the raised-alert routes: a 404
// that carries no code. The routes themselves always answer a missing alert with code not_found.
func raisedAlertsMissing(err error) bool {
	var apiErr *APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound && apiErr.Code == ""
}

// ListRaisedAlerts reads one page of the organization's alerts, latest activity first.
func (c *Client) ListRaisedAlerts(p ListRaisedAlertsParams) (*RaisedAlertsPage, error) {
	q := url.Values{}
	for _, s := range p.Status {
		q.Add("status", s)
	}
	if p.ProjectID != "" {
		q.Set("project", p.ProjectID)
	}
	if p.EnvironmentID != "" {
		q.Set("environment", p.EnvironmentID)
	}
	if p.Cursor != "" {
		q.Set("cursor", p.Cursor)
	}
	if p.Limit > 0 {
		q.Set("limit", strconv.Itoa(p.Limit))
	}
	endpoint := fmt.Sprintf("%s/cli/alerts/raised", c.baseURL)
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	var page RaisedAlertsPage
	if err := c.doGet(endpoint, &page); err != nil {
		if raisedAlertsMissing(err) {
			return nil, fmt.Errorf("%s: %w", raisedAlertsUnsupported, err)
		}
		return nil, fmt.Errorf("failed to list alerts: %w", err)
	}
	if page.Alerts == nil {
		page.Alerts = []RaisedAlert{}
	}
	return &page, nil
}

// GetRaisedAlert reads alert id of the caller's organization.
func (c *Client) GetRaisedAlert(id string) (*RaisedAlert, error) {
	var resp struct {
		Alert RaisedAlert `json:"alert"`
	}
	if err := c.doGet(fmt.Sprintf("%s/cli/alerts/raised/%s", c.baseURL, url.PathEscape(id)), &resp); err != nil {
		if raisedAlertsMissing(err) {
			return nil, fmt.Errorf("%s: %w", raisedAlertsUnsupported, err)
		}
		return nil, fmt.Errorf("failed to read alert %s: %w", id, err)
	}
	return &resp.Alert, nil
}
