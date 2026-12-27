// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"net/http"
	"strings"
	"testing"
)

func TestGetJobRelated_DecodesTheChainAndTheApproval(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{
		"related": {
			"typical_seconds": 312,
			"typical_runs": 7,
			"rerun_of": null,
			"rerun_as": "j9",
			"chain": [
				{"id": "p1", "job_type": "PLAN", "status": "SUCCESS", "destroy_plan": false, "created_at": "2026-12-27T10:00:00.000Z"},
				{"id": "d1", "job_type": "DEPLOY", "status": "FAILED", "destroy_plan": false, "created_at": "2026-12-27T10:05:00.000Z"}
			],
			"design_since": {"writes": 2, "last_at": "2026-12-27T11:00:00.000Z"}
		},
		"approval": {
			"id": "a1", "plan_job_id": "p1", "plan_sha256": "abc", "operation": "deploy", "status": "consumed",
			"requested_at": "2026-12-27T10:01:00.000Z", "expires_at": "2026-12-27T11:01:00.000Z",
			"decided_at": "2026-12-27T10:02:00.000Z", "consumed_job_id": "d1"
		}
	}`)
	out, err := client.GetJobRelated("d1")
	if err != nil {
		t.Fatal(err)
	}
	if got.path != "/api/cli/jobs/d1/related" {
		t.Errorf("asked %q", got.path)
	}
	if len(out.Related.Chain) != 2 || out.Related.Chain[1].Status != "FAILED" {
		t.Errorf("chain: %+v", out.Related.Chain)
	}
	if out.Related.RerunAs == nil || *out.Related.RerunAs != "j9" || out.Related.RerunOf != nil {
		t.Errorf("lineage: %+v", out.Related)
	}
	if out.Approval == nil || out.Approval.Status != "consumed" || out.Approval.ConsumedJobID == nil {
		t.Errorf("approval: %+v", out.Approval)
	}
}

func TestGetJobRelated_NoApprovalIsNil(t *testing.T) {
	var got capture
	client := newCapturingClient(t, &got, `{"related":{"typical_seconds":null,"typical_runs":0,"rerun_of":null,"rerun_as":null,"chain":[],"design_since":null},"approval":null}`)
	out, err := client.GetJobRelated("j1")
	if err != nil {
		t.Fatal(err)
	}
	if out.Approval != nil || out.Related.TypicalSeconds != nil || out.Related.DesignSince != nil {
		t.Errorf("got %+v", out)
	}
}

func TestGetJobRelated_AFailedReadNamesTheJob(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"Job not found"}`))
	}))
	if _, err := client.GetJobRelated("j1"); err == nil || !strings.Contains(err.Error(), "related to j1") {
		t.Errorf("err = %v", err)
	}
}
