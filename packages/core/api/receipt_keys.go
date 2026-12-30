// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// PublicReceiptKeysPath is where a control plane publishes the public half of its platform
// receipt-signing keys, readable without signing in. It is served by the console at the web
// origin's root, not under /api, so the URL a person reads in the docs is the one the CLI fetches.
const PublicReceiptKeysPath = "/.well-known/alethia-receipt-keys.json"

// publicReceiptKeysLimit caps how much of the public key document is read. The document holds a
// handful of 32-byte keys; anything larger is not that document.
const publicReceiptKeysLimit = 64 << 10

// PublicReceiptKeysURL is the full URL of the published key set for this client's control plane.
func (c *Client) PublicReceiptKeysURL() string {
	return strings.TrimSuffix(c.baseURL, "/api") + PublicReceiptKeysPath
}

// GetPublicReceiptKeys fetches the platform receipt-signing public keys from the control plane's
// public document. It sends NO credential, on purpose: the document is public, and a verifier who
// has never signed in must get the same answer as one who has. It does not go through send, whose
// 401 path would read the stored credential and attach it.
func (c *Client) GetPublicReceiptKeys() ([]SigningKey, error) {
	endpoint := c.PublicReceiptKeysURL()
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}
	setClientHeaders(req)
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, &TransportError{Err: err}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, responseError(resp)
	}

	var doc SigningKeysResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, publicReceiptKeysLimit)).Decode(&doc); err != nil {
		return nil, fmt.Errorf("read %s: %w", endpoint, err)
	}
	return doc.SigningKeys, nil
}
