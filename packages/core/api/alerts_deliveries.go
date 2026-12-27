// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"fmt"
	"net/url"
	"strconv"
)

// The organization's alert delivery history, read the way the console's Alerts page reads it
// (GET /api/cli/alerts/deliveries; apps/console/lib/queries/alerts-lists.ts). This read never acts
// on a delivery: a person retries one in the console.

// The statuses a delivery can be in (the alert_delivery_status enum).
const (
	DeliveryStatusPending = "pending"
	DeliveryStatusSent    = "sent"
	DeliveryStatusFailed  = "failed"
	DeliveryStatusDead    = "dead"
)

// AlertDelivery is one message a rule sent or tried to send, as GET /api/cli/alerts/deliveries lists
// it. ChannelID and Channel are nil once the destination it went to is deleted; the row is kept.
type AlertDelivery struct {
	ID string `json:"id"`
	// Event is the event key the message was about, such as system.deploy.failed.
	Event     string  `json:"event"`
	Title     string  `json:"title"`
	Status    string  `json:"status"`
	Attempts  int     `json:"attempts"`
	LastError *string `json:"last_error"`
	// CreatedAt and SentAt are RFC 3339 instants; SentAt is nil until it was delivered.
	CreatedAt string  `json:"created_at"`
	SentAt    *string `json:"sent_at"`
	ChannelID *string `json:"channel_id"`
	Channel   *string `json:"channel"`
}

// AlertDeliveriesPage is one page of GET /api/cli/alerts/deliveries. NextCursor is nil on the last page.
type AlertDeliveriesPage struct {
	Deliveries []AlertDelivery `json:"deliveries"`
	NextCursor *string         `json:"next_cursor"`
}

// ListAlertDeliveriesParams filter the deliveries and choose one keyset page. An empty Status lists
// every status; Limit 0 asks for the server's default page (50, at most 100).
type ListAlertDeliveriesParams struct {
	Status    []string
	ChannelID string
	Cursor    string
	Limit     int
}

// alertDeliveriesUnsupported is what the CLI says against a control plane that predates the read.
const alertDeliveriesUnsupported = "this control plane cannot list alert deliveries: it is older than this CLI " +
	"(no /api/cli/alerts/deliveries). Upgrade the control plane, or open the Alerts page in the console"

// ListAlertDeliveries reads one page of the organization's deliveries, newest first.
func (c *Client) ListAlertDeliveries(p ListAlertDeliveriesParams) (*AlertDeliveriesPage, error) {
	q := url.Values{}
	for _, s := range p.Status {
		q.Add("status", s)
	}
	if p.ChannelID != "" {
		q.Set("channel", p.ChannelID)
	}
	if p.Cursor != "" {
		q.Set("cursor", p.Cursor)
	}
	if p.Limit > 0 {
		q.Set("limit", strconv.Itoa(p.Limit))
	}
	endpoint := fmt.Sprintf("%s/cli/alerts/deliveries", c.baseURL)
	if len(q) > 0 {
		endpoint += "?" + q.Encode()
	}
	var page AlertDeliveriesPage
	if err := c.doGet(endpoint, &page); err != nil {
		if raisedAlertsMissing(err) {
			return nil, fmt.Errorf("%s: %w", alertDeliveriesUnsupported, err)
		}
		return nil, fmt.Errorf("failed to list alert deliveries: %w", err)
	}
	if page.Deliveries == nil {
		page.Deliveries = []AlertDelivery{}
	}
	return &page, nil
}
