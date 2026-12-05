// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
)

// Audit-log streaming (#8660): the `/api/cli/audit-stream` routes, which run the console's own
// audit-stream reads and writes as the token's caller. These mirror the wire contract in
// apps/console/lib/validations/cli-audit-stream.ts; audit_stream_contract_test.go strict-decodes the
// generated fixtures into them.
//
// THE SECRET. A destination's secret (a webhook signing key, a Splunk HEC token, a Datadog API key)
// is write-only: AuditStreamDestinationRequest carries it to the control plane, and no answer brings
// it back. AuditStreamDestination says only CredentialStored.

// AuditStreamEgress is the set of addresses deliveries leave from. Published is false until a fixed
// set is published, and always on a self-managed instance.
type AuditStreamEgress struct {
	Published bool     `json:"published"`
	Addresses []string `json:"addresses"`
}

// AuditStreamStatus is whether the organization can stream its audit log, whether the caller may
// change destinations, and this instance's delivery settings.
type AuditStreamStatus struct {
	Entitled                  bool              `json:"entitled"`
	CanManage                 bool              `json:"can_manage"`
	MaxDestinations           int               `json:"max_destinations"`
	NonPublicAddressesAllowed bool              `json:"non_public_addresses_allowed"`
	Egress                    AuditStreamEgress `json:"egress"`
}

// AuditStreamConfig is a destination's non-secret settings. Kind says which fields apply:
// webhook (URL, Format), splunk_hec (URL, Index, Sourcetype, Source), datadog (Site, Service, Tags)
// and s3 (Bucket, Region, Prefix, RoleARN). The others are left out.
type AuditStreamConfig struct {
	Kind       string   `json:"kind"`
	URL        string   `json:"url,omitempty"`
	Format     string   `json:"format,omitempty"`
	Index      string   `json:"index,omitempty"`
	Sourcetype string   `json:"sourcetype,omitempty"`
	Source     string   `json:"source,omitempty"`
	Site       string   `json:"site,omitempty"`
	Service    string   `json:"service,omitempty"`
	Tags       []string `json:"tags,omitempty"`
	Bucket     string   `json:"bucket,omitempty"`
	Region     string   `json:"region,omitempty"`
	Prefix     string   `json:"prefix,omitempty"`
	RoleARN    string   `json:"role_arn,omitempty"`
}

// AuditStreamDestination is one destination with its delivery state. Never its secret.
type AuditStreamDestination struct {
	ID                  string            `json:"id"`
	Name                string            `json:"name"`
	Kind                string            `json:"kind"`
	Config              AuditStreamConfig `json:"config"`
	CredentialStored    bool              `json:"credential_stored"`
	Enabled             bool              `json:"enabled"`
	State               string            `json:"state"`
	ConsecutiveFailures int               `json:"consecutive_failures"`
	LastError           *string           `json:"last_error"`
	StartsAt            string            `json:"starts_at"`
	LastAttemptAt       *string           `json:"last_attempt_at"`
	LastSuccessAt       *string           `json:"last_success_at"`
	NextAttemptAt       *string           `json:"next_attempt_at"`
	StateChangedAt      *string           `json:"state_changed_at"`
	CreatedAt           string            `json:"created_at"`
	UpdatedAt           string            `json:"updated_at"`
}

// AuditStreamDestinationRequest is a create (Name and Config set) or an edit (any of them set). A
// field left nil or empty is left out, so an edit keeps it; Secret is sent only when given, and an
// edit without one keeps the stored secret.
type AuditStreamDestinationRequest struct {
	Name   string             `json:"name,omitempty"`
	Config *AuditStreamConfig `json:"config,omitempty"`
	Secret string             `json:"secret,omitempty"`
}

// auditStreamURL is the audit-stream route at path below the API base.
func (c *Client) auditStreamURL(path string) string {
	return fmt.Sprintf("%s/cli/audit-stream%s", c.baseURL, path)
}

// auditStreamDestinationURL is the route of one destination, at path below it.
func (c *Client) auditStreamDestinationURL(id, path string) string {
	return c.auditStreamURL("/destinations/" + url.PathEscape(id) + path)
}

// GetAuditStreamStatus returns whether the organization can stream, whether the caller may change
// destinations, and the egress addresses.
func (c *Client) GetAuditStreamStatus() (*AuditStreamStatus, error) {
	var resp struct {
		AuditStream *AuditStreamStatus `json:"audit_stream"`
	}
	if err := c.doGet(c.auditStreamURL(""), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the audit-stream status: %w", err)
	}
	return resp.AuditStream, nil
}

// ListAuditStreamDestinations returns the organization's destinations, oldest first.
func (c *Client) ListAuditStreamDestinations() ([]AuditStreamDestination, error) {
	var resp struct {
		Destinations []AuditStreamDestination `json:"destinations"`
	}
	if err := c.doGet(c.auditStreamURL("/destinations"), &resp); err != nil {
		return nil, fmt.Errorf("failed to list audit-stream destinations: %w", err)
	}
	return resp.Destinations, nil
}

// destinationResponse is the answer of every write that leaves a destination in place.
type destinationResponse struct {
	Destination *AuditStreamDestination `json:"destination"`
}

// CreateAuditStreamDestination creates a destination. Streaming starts now, with no backfill.
func (c *Client) CreateAuditStreamDestination(req AuditStreamDestinationRequest) (*AuditStreamDestination, error) {
	var resp destinationResponse
	if err := c.doPost(c.auditStreamURL("/destinations"), req, &resp); err != nil {
		return nil, fmt.Errorf("failed to create the audit-stream destination: %w", err)
	}
	return resp.Destination, nil
}

// UpdateAuditStreamDestination edits a destination; the edit re-validates it.
func (c *Client) UpdateAuditStreamDestination(id string, req AuditStreamDestinationRequest) (*AuditStreamDestination, error) {
	var resp destinationResponse
	if err := c.doPatch(c.auditStreamDestinationURL(id, ""), req, &resp); err != nil {
		return nil, fmt.Errorf("failed to edit the audit-stream destination: %w", err)
	}
	return resp.Destination, nil
}

// RevalidateAuditStreamDestination checks a destination's settings again and tries it at once.
func (c *Client) RevalidateAuditStreamDestination(id string) (*AuditStreamDestination, error) {
	var resp destinationResponse
	if err := c.doPost(c.auditStreamDestinationURL(id, "/revalidate"), struct{}{}, &resp); err != nil {
		return nil, fmt.Errorf("failed to re-validate the audit-stream destination: %w", err)
	}
	return resp.Destination, nil
}

// SetAuditStreamDestinationEnabled pauses (false) or resumes (true) a destination.
func (c *Client) SetAuditStreamDestinationEnabled(id string, enabled bool) (*AuditStreamDestination, error) {
	var resp destinationResponse
	body := struct {
		Enabled bool `json:"enabled"`
	}{enabled}
	if err := c.doPut(c.auditStreamDestinationURL(id, "/enabled"), body, &resp); err != nil {
		verb := "pause"
		if enabled {
			verb = "resume"
		}
		return nil, fmt.Errorf("failed to %s the audit-stream destination: %w", verb, err)
	}
	return resp.Destination, nil
}

// DeleteAuditStreamDestination deletes a destination and its stored secret.
func (c *Client) DeleteAuditStreamDestination(id string) error {
	if err := c.doDelete(c.auditStreamDestinationURL(id, "")); err != nil {
		return fmt.Errorf("failed to delete the audit-stream destination: %w", err)
	}
	return nil
}
