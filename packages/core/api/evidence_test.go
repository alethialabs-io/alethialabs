// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestListEvidence_SendsTheFiltersAndReadsTheRows(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"environments":[{
		"environment_id":"e1","environment_name":"prod","project_id":"p1","project_name":"web","stage":"production",
		"provider":"aws","region":"eu-west-1","attention":"drifted","states":["drift","exception"],"destroyed":false,
		"verify":{"job_id":"j1","job_type":"DEPLOY","verdict":"pass","evaluated_at":"2026-12-27T10:00:00.000Z","has_receipt":true},
		"applied":{"job_id":"j1","applied_at":"2026-12-27T10:05:00.000Z","applied_by":null},
		"signature":{"ok":true,"verified":true,"trust":"platform","key_id":"k1"},
		"drift":{"in_sync":false,"drifted":2,"scanned_at":"2026-12-27T11:00:00.000Z"},
		"security":null,
		"exceptions":[{"job_id":"j0","controls":["CKV_AWS_1"],"expiry":null}]
	}],"next_cursor":"c2"}`)
	page, err := client.ListEvidence(ListEvidenceParams{State: []string{"drift", "stopped"}, Cloud: []string{"aws"}, Search: "web", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if got.path != "/api/cli/evidence" {
		t.Errorf("asked %q", got.path)
	}
	q, _ := url.ParseQuery(got.query)
	if len(q["state"]) != 2 || q.Get("cloud") != "aws" || q.Get("search") != "web" || q.Get("limit") != "10" || q.Has("cursor") {
		t.Errorf("query %q", got.query)
	}
	if len(page.Environments) != 1 || page.Environments[0].Drift.Drifted != 2 || !page.Environments[0].Signature.OK {
		t.Errorf("rows %+v", page.Environments)
	}
	if page.NextCursor == nil || *page.NextCursor != "c2" {
		t.Errorf("next %v", page.NextCursor)
	}
}

func TestListEvidenceExceptions_PagesAndNeverReturnsANilList(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"exceptions":null,"next_cursor":null}`)
	page, err := client.ListEvidenceExceptions("c1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if got.path != "/api/cli/evidence/exceptions" || got.query != "cursor=c1" {
		t.Errorf("asked %q ? %q", got.path, got.query)
	}
	if page.Exceptions == nil || page.NextCursor != nil {
		t.Errorf("got %+v", page)
	}
}

func TestListEvidence_FailedReadsSayWhatTheyRead(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"Invalid query"}`))
	}))
	if _, err := client.ListEvidence(ListEvidenceParams{}); err == nil || !strings.Contains(err.Error(), "list evidence") {
		t.Errorf("list: %v", err)
	}
	if _, err := client.ListEvidenceExceptions("", 0); err == nil || !strings.Contains(err.Error(), "verification exceptions") {
		t.Errorf("exceptions: %v", err)
	}
}

func TestListEvidence_AnEmptyAnswerIsAnEmptyListNeverNil(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"environments":null,"next_cursor":null}`)
	page, err := client.ListEvidence(ListEvidenceParams{Project: []string{"p1"}, Cursor: "c9"})
	if err != nil {
		t.Fatal(err)
	}
	if got.query != "cursor=c9&project=p1" {
		t.Errorf("asked %q", got.query)
	}
	if page.Environments == nil || len(page.Environments) != 0 {
		t.Errorf("got %+v", page)
	}
}
