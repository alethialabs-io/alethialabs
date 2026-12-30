// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"net/http"
	"testing"
)

// The public key document is fetched from the web origin's root, never under /api, and with no
// credential attached even though the client holds one.
func TestGetPublicReceiptKeys_NoCredentialAtWellKnownPath(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != PublicReceiptKeysPath {
			t.Errorf("path = %q, want %q", r.URL.Path, PublicReceiptKeysPath)
		}
		if got := r.Header.Get("Authorization"); got != "" {
			t.Errorf("Authorization sent to the public document: %q", got)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"signing_keys":[{"key_id":"abcd","public_key":"x","algorithm":"ed25519","source":"platform","active":true}]}`))
	}))
	keys, err := client.GetPublicReceiptKeys()
	if err != nil {
		t.Fatalf("GetPublicReceiptKeys: %v", err)
	}
	if len(keys) != 1 || keys[0].KeyID != "abcd" || keys[0].Source != "platform" {
		t.Fatalf("keys = %+v", keys)
	}
}

// A control plane that does not publish the document answers with an error, never an empty set
// that a caller could read as "nothing to trust, but fine".
func TestGetPublicReceiptKeys_NotPublished(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"error":"no platform signing key"}`, http.StatusNotFound)
	}))
	if _, err := client.GetPublicReceiptKeys(); err == nil {
		t.Fatal("want an error for a 404")
	}
}
