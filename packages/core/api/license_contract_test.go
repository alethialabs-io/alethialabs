// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The instance-license fixtures (#8937), generated from apps/console/lib/validations/cli-license.ts,
// strict-decoded into the Go types the CLI uses, so a field added, removed or renamed on either side
// fails here.

// TestContract_License decodes each fixture into the type that reads it.
func TestContract_License(t *testing.T) {
	cases := []struct {
		file string
		v    any
	}{
		{"license_status.json", &struct {
			License LicenseStatus `json:"license"`
		}{}},
		{"license_check.json", &struct {
			Result LicenseCheck `json:"result"`
		}{}},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			strictDecode(t, c.file, c.v)
			assertNoExtraStructKeys(t, c.file, c.v)
		})
	}
}

// TestLicense_ClientCallsTheRoute holds each client method to its route, method and body.
func TestLicense_ClientCallsTheRoute(t *testing.T) {
	type call struct{ method, path, body string }
	var got []call
	fixture := map[string]string{
		"GET /api/cli/license":        "license_status.json",
		"POST /api/cli/license/check": "license_check.json",
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, call{r.Method, r.URL.Path, string(b)})
		name, ok := fixture[r.Method+" "+r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		data, err := os.ReadFile(filepath.Join("testdata", name))
		if err != nil {
			t.Errorf("read %s: %v", name, err)
		}
		_, _ = w.Write(data)
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}

	status, err := c.GetLicenseStatus()
	if err != nil || status == nil || status.State == "" {
		t.Fatalf("GetLicenseStatus = %+v, %v", status, err)
	}
	check, err := c.CheckLicense("a.b.c")
	if err != nil || check == nil || check.Kind != "valid" || check.Replaces == nil || check.CapabilityDelta == nil {
		t.Fatalf("CheckLicense = %+v, %v", check, err)
	}
	if len(got) != 2 {
		t.Fatalf("made %d calls, want 2: %v", len(got), got)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(got[1].body), &body); err != nil {
		t.Fatalf("the check sent a body that is not an object: %s", got[1].body)
	}
	if body["license"] != "a.b.c" || len(body) != 1 {
		t.Errorf("check body = %v, want only the license text", body)
	}
}

// TestLicense_ClientReportsARefusal holds every client method to returning the control plane's
// refusal, wrapped with what it was doing, and no record.
func TestLicense_ClientReportsARefusal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"Only someone who runs this instance can check a license.","code":"forbidden"}`))
	}))
	defer srv.Close()
	c := &Client{baseURL: srv.URL + "/api", httpClient: srv.Client()}
	calls := map[string]func() error{
		"status": func() error { _, err := c.GetLicenseStatus(); return err },
		"check":  func() error { _, err := c.CheckLicense("a.b.c"); return err },
	}
	for name, call := range calls {
		var apiErr *APIError
		if err := call(); !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusForbidden {
			t.Errorf("%s: err = %v, want the control plane's refusal", name, err)
		}
	}
}
