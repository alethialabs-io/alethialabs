// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestCivoVolumes_ListAndDelete pins the two calls the teardown sweep makes: the paths, the region
// query, the bearer token, the decoded fields, and that a refusal never carries the token.
func TestCivoVolumes_ListAndDelete(t *testing.T) {
	const token = "civo-secret-token"
	t.Setenv("CIVO_TOKEN", token)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
		}
		if r.URL.Query().Get("region") != "FRA1" {
			t.Errorf("region = %q", r.URL.Query().Get("region"))
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/volumes":
			_, _ = w.Write([]byte(`[{"id":"v1","name":"pvc-1","network_id":"n1","cluster_id":"","status":"available","size_gb":1}]`))
		case r.Method == http.MethodDelete && r.URL.Path == "/volumes/v1":
			_, _ = w.Write([]byte(`{"result":"success"}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/volumes/v2":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"volume_attached"}`))
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	prev := civoAPIBase
	civoAPIBase = srv.URL
	defer func() { civoAPIBase = prev }()

	vols, err := ListCivoVolumes(context.Background(), "FRA1")
	if err != nil {
		t.Fatal(err)
	}
	if len(vols) != 1 || vols[0] != (CivoVolume{ID: "v1", Name: "pvc-1", NetworkID: "n1", Status: CivoVolumeAvailable, SizeGB: 1}) {
		t.Errorf("volumes = %+v", vols)
	}
	if err := DeleteCivoVolume(context.Background(), "FRA1", "v1"); err != nil {
		t.Errorf("delete v1: %v", err)
	}
	err = DeleteCivoVolume(context.Background(), "FRA1", "v2")
	if err == nil || !strings.Contains(err.Error(), "409") {
		t.Errorf("an attached volume's refusal = %v, want the 409", err)
	}
	if err != nil && strings.Contains(err.Error(), token) {
		t.Error("the token leaked into an error")
	}
}

// TestCivoVolumes_NoToken: without CIVO_TOKEN nothing is sent.
func TestCivoVolumes_NoToken(t *testing.T) {
	t.Setenv("CIVO_TOKEN", "")
	if _, err := ListCivoVolumes(context.Background(), "FRA1"); err == nil {
		t.Error("listed without a token")
	}
}
