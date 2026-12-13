// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// noRetryDelay makes the retry loop immediate for the duration of one test.
func noRetryDelay(t *testing.T) {
	t.Helper()
	prev := gcpTokenRetryDelay
	gcpTokenRetryDelay = time.Millisecond
	t.Cleanup(func() { gcpTokenRetryDelay = prev })
}

// TestGCPToken_RetriesATransient5xx is #9305: one 504 from Google's token endpoint used to fail
// the whole deploy. The second request succeeds, so the mint must succeed.
func TestGCPToken_RetriesATransient5xx(t *testing.T) {
	noRetryDelay(t)
	var calls atomic.Int32
	tokGoogleCredentials(t, func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusGatewayTimeout)
			_, _ = w.Write([]byte(`upstream request timeout`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"ya29.after-retry","token_type":"Bearer","expires_in":3600}`))
	})
	tok, _, err := mintGCPToken(context.Background())
	if err != nil {
		t.Fatalf("mintGCPToken: %v (a single 504 must be retried)", err)
	}
	if tok != "ya29.after-retry" {
		t.Fatalf("token = %q", tok)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("token endpoint called %d times, want 2", got)
	}
}

// TestGCPToken_GivesUpAfterTheBound keeps a persistent outage from retrying forever.
func TestGCPToken_GivesUpAfterTheBound(t *testing.T) {
	noRetryDelay(t)
	var calls atomic.Int32
	tokGoogleCredentials(t, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	if _, _, err := mintGCPToken(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "obtain GCP access token") {
		t.Fatalf("err = %v, want the token failure", err)
	}
	if got := calls.Load(); got != gcpTokenAttempts {
		t.Fatalf("token endpoint called %d times, want %d", got, gcpTokenAttempts)
	}
}

// TestGCPToken_DoesNotRetryARefusal keeps a real misconfiguration (a 4xx) from being hidden or
// slowed down by retries.
func TestGCPToken_DoesNotRetryARefusal(t *testing.T) {
	noRetryDelay(t)
	var calls atomic.Int32
	tokGoogleCredentials(t, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"unauthorized_client"}`))
	})
	if _, _, err := mintGCPToken(context.Background()); err == nil {
		t.Fatal("a 403 must fail")
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("token endpoint called %d times, want 1", got)
	}
}

// TestGCPTokenTransient_ExternalAccountProse covers the Workload Identity Federation error, which
// carries the status only as text: the exact message from nightly 48858571950.
func TestGCPTokenTransient_ExternalAccountProse(t *testing.T) {
	err := errors.New(`oauth2/google/externalaccount: status code 504: upstream request timeout`)
	if !gcpTokenTransient(err) {
		t.Fatal("a 504 from the external-account exchange must be transient")
	}
	if gcpTokenTransient(errors.New(`oauth2/google/externalaccount: status code 403: denied`)) {
		t.Fatal("a 403 must not be transient")
	}
}
