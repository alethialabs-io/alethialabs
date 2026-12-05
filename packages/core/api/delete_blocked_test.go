// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"
)

// blockedBody is a 409 `delete_blocked` answer with n environment blockers, in the shape
// apps/console/lib/deletion/describe.ts deleteBlockedBody sends.
func blockedBody(n int) map[string]any {
	blockers := make([]map[string]any, 0, n)
	for i := 0; i < n; i++ {
		blockers = append(blockers, map[string]any{
			"kind":             "environment",
			"ref":              fmt.Sprintf("shop/env-%03d", i),
			"project_id":       "11111111-1111-4111-8111-111111111111",
			"project_name":     "shop",
			"environment_id":   fmt.Sprintf("22222222-2222-4222-8222-%012d", i),
			"environment_name": fmt.Sprintf("env-%03d", i),
			"runner_id":        nil,
			"status":           "ACTIVE",
			"resources":        47,
			"resolve":          []string{"destroy", "release"},
			"facts":            "47 resources",
			"reason":           "This environment is running in your cloud. Deleting would leave it there with nothing in Alethia that names it.",
		})
	}
	return map[string]any{
		"error":    "shop/env-000 blocks disconnecting this cloud account. Destroy or release it first.",
		"code":     CodeDeleteBlocked,
		"blockers": blockers,
	}
}

// disconnectAnswering is a client whose disconnect route answers status with body.
func disconnectAnswering(t *testing.T, status int, body any) *Client {
	t.Helper()
	return newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}))
}

// TestResponseError_DeleteBlockedCarriesTheList: a 409 delete_blocked reaches the caller as an
// APIError carrying the code, the sentence and every blocker with its rendered sentences.
func TestResponseError_DeleteBlockedCarriesTheList(t *testing.T) {
	isolateConfigDir(t)
	c := disconnectAnswering(t, http.StatusConflict, blockedBody(1))

	err := c.DisconnectProviderIdentity("gcp", "id-1")
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("want an APIError, got %v", err)
	}
	if apiErr.Code != CodeDeleteBlocked || apiErr.StatusCode != http.StatusConflict {
		t.Fatalf("code %q status %d, want delete_blocked 409", apiErr.Code, apiErr.StatusCode)
	}
	if len(apiErr.Blockers) != 1 {
		t.Fatalf("got %d blockers, want 1", len(apiErr.Blockers))
	}
	b := apiErr.Blockers[0]
	if b.Ref != "shop/env-000" || b.Facts != "47 resources" || b.Resources == nil || *b.Resources != 47 {
		t.Errorf("blocker = %+v", b)
	}
	if b.Status == nil || *b.Status != "ACTIVE" || b.RunnerID != nil || len(b.Resolve) != 2 {
		t.Errorf("blocker = %+v", b)
	}
}

// TestResponseError_ALongBlockerListIsNotCut: an organization's list runs past the 8 KiB every other
// failure body is cut at; a 409 is read further, so the list and its code survive.
func TestResponseError_ALongBlockerListIsNotCut(t *testing.T) {
	isolateConfigDir(t)
	body := blockedBody(60)
	raw, _ := json.Marshal(body)
	if len(raw) <= errorBodyLimit {
		t.Fatalf("the fixture is %d bytes; it must exceed errorBodyLimit to test anything", len(raw))
	}
	c := disconnectAnswering(t, http.StatusConflict, body)

	var apiErr *APIError
	if err := c.DisconnectProviderIdentity("gcp", "id-1"); !errors.As(err, &apiErr) {
		t.Fatalf("want an APIError, got %v", err)
	}
	if apiErr.Code != CodeDeleteBlocked || len(apiErr.Blockers) != 60 {
		t.Fatalf("code %q with %d blockers, want delete_blocked with 60", apiErr.Code, len(apiErr.Blockers))
	}
}

// TestResponseError_BlockersOnlyOnDeleteBlocked: a list under any other code is not read as one.
func TestResponseError_BlockersOnlyOnDeleteBlocked(t *testing.T) {
	isolateConfigDir(t)
	body := blockedBody(1)
	body["code"] = "conflict"
	c := disconnectAnswering(t, http.StatusConflict, body)

	var apiErr *APIError
	if err := c.DisconnectProviderIdentity("gcp", "id-1"); !errors.As(err, &apiErr) {
		t.Fatalf("want an APIError, got %v", err)
	}
	if apiErr.Blockers != nil {
		t.Errorf("blockers = %+v, want nil under code conflict", apiErr.Blockers)
	}
}
