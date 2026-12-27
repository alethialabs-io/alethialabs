// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// civoClustersServer answers GET /kubernetes/clusters with pages, one cluster list per page, and
// GET /kubernetes/clusters/{id} with that cluster's kubeconfig. It fails the test on any other path,
// a wrong region, or a missing token.
func civoClustersServer(t *testing.T, pages [][]string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" || r.URL.Query().Get("region") != "FRA1" {
			t.Errorf("unauthenticated or wrong-region request %s", r.URL)
			http.Error(w, "no", http.StatusForbidden)
			return
		}
		if id, ok := strings.CutPrefix(r.URL.Path, "/kubernetes/clusters/"); ok {
			_, _ = fmt.Fprintf(w, `{"id":%q,"kubeconfig":"kc-for-%s"}`, id, id)
			return
		}
		if r.URL.Path != "/kubernetes/clusters" {
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		page := 1
		_, _ = fmt.Sscanf(r.URL.Query().Get("page"), "%d", &page)
		var items []string
		if page >= 1 && page <= len(pages) {
			for _, n := range pages[page-1] {
				items = append(items, fmt.Sprintf(`{"id":"id-%s","name":%q}`, n, n))
			}
		}
		_, _ = fmt.Fprintf(w, `{"page":%d,"pages":%d,"per_page":20,"items":[%s]}`, page, len(pages), strings.Join(items, ","))
	}))
	prev := civoAPIBase
	civoAPIBase = srv.URL
	t.Cleanup(func() { civoAPIBase = prev; srv.Close() })
	t.Setenv("CIVO_TOKEN", "tok")
	return srv
}

// TestResolveCivoKubeconfig_FindsTheClusterOnALaterPage: the name is matched exactly across pages,
// the region is normalised from the console's spelling, and the kubeconfig is that cluster's.
func TestResolveCivoKubeconfig_FindsTheClusterOnALaterPage(t *testing.T) {
	civoClustersServer(t, [][]string{{"other", "env-a-1"}, {"env-a"}})
	kc, err := ResolveCivoKubeconfig(context.Background(), "fra1", "env-a")
	if err != nil {
		t.Fatalf("ResolveCivoKubeconfig: %v", err)
	}
	if kc != "kc-for-id-env-a" {
		t.Errorf("kubeconfig = %q, want the env-a cluster's", kc)
	}
}

// TestFindCivoClusterID_Refusals: an absent name, an empty name and an ambiguous name are errors,
// never a guess; a missing token stops before any request.
func TestFindCivoClusterID_Refusals(t *testing.T) {
	civoClustersServer(t, [][]string{{"dup", "x"}, {"dup"}})
	if _, err := FindCivoClusterID(context.Background(), "FRA1", "absent"); !errors.Is(err, ErrCivoClusterNotFound) {
		t.Errorf("absent name: err = %v, want ErrCivoClusterNotFound", err)
	}
	if _, err := FindCivoClusterID(context.Background(), "FRA1", " "); err == nil {
		t.Error("an empty name was looked up")
	}
	if _, err := FindCivoClusterID(context.Background(), "FRA1", "dup"); err == nil || !strings.Contains(err.Error(), "2 civo clusters") {
		t.Errorf("ambiguous name: err = %v, want a refusal naming the count", err)
	}
	t.Setenv("CIVO_TOKEN", "")
	if _, err := ResolveCivoKubeconfig(context.Background(), "FRA1", "x"); err == nil {
		t.Error("a missing CIVO_TOKEN was accepted")
	}
}

// TestFindCivoClusterID_APIErrorDoesNotEchoTheToken: a refused list fails without the token in the
// error text.
func TestFindCivoClusterID_APIErrorDoesNotEchoTheToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"code":"database_api_key_not_found"}`)
	}))
	defer srv.Close()
	prev := civoAPIBase
	civoAPIBase = srv.URL
	defer func() { civoAPIBase = prev }()
	t.Setenv("CIVO_TOKEN", "secret-token")
	_, err := FindCivoClusterID(context.Background(), "FRA1", "a")
	if err == nil || strings.Contains(err.Error(), "secret-token") {
		t.Errorf("err = %v, want a failure without the token", err)
	}
}
