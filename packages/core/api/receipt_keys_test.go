// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"errors"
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

// A body that is not the key document is an error, not an empty set.
func TestGetPublicReceiptKeys_NotJSON(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("<html>sign in</html>"))
	}))
	if _, err := client.GetPublicReceiptKeys(); err == nil {
		t.Fatal("want an error for a body that is not JSON")
	}
}

// An unreachable control plane is a transport error, which the CLI classifies as unavailable.
func TestGetPublicReceiptKeys_Unreachable(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	client.baseURL = "http://127.0.0.1:1/api"
	_, err := client.GetPublicReceiptKeys()
	var te *TransportError
	if !errors.As(err, &te) {
		t.Fatalf("err = %v, want a TransportError", err)
	}
}

// An origin that is not a URL fails before anything is sent.
func TestGetPublicReceiptKeys_BadOrigin(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("a request was sent for an origin that is not a URL")
	}))
	client.baseURL = "http://bad\x7fhost/api"
	if _, err := client.GetPublicReceiptKeys(); err == nil {
		t.Fatal("want an error for an origin that is not a URL")
	}
}
