// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"strings"
	"testing"
)

// TestFormatJobFailure pins the defensive contract: every input shape — including the malformed
// ones — must produce a NON-EMPTY, LABELLED block and never panic. This runs inside a test failure
// report, so a panic here would replace the real cause with its own stack.
func TestFormatJobFailure(t *testing.T) {
	tests := []struct {
		name   string
		errMsg string
		meta   []byte
		want   []string
	}{
		{
			name:   "nil metadata is labelled, not silent",
			errMsg: "boom",
			meta:   nil,
			want:   []string{"error_message: boom", "execution_metadata: (absent"},
		},
		{
			name:   "empty error message is labelled",
			errMsg: "   ",
			meta:   []byte(`{}`),
			want:   []string{"error_message: (empty", "gitops_status: (absent"},
		},
		{
			name:   "undecodable metadata reports itself",
			errMsg: "boom",
			meta:   []byte(`{ not json`),
			want:   []string{"execution_metadata: (undecodable"},
		},
		{
			name:   "gitops_status without a failed step still renders every field",
			errMsg: "boom",
			meta:   []byte(`{"gitops_status":{"mode":"direct"}}`),
			want:   []string{"gitops_status.mode:        direct", "gitops_status.failed_step: (none)"},
		},
		{
			name:   "a cloud-capacity failure names its class and the next step (#9543)",
			errMsg: "cloud capacity: the cloud region is out of capacity for this size; try another size, zone or region (azure RegionalAllocationFailed on module.azure_db[0].azurerm_postgresql_flexible_server.this[0]).",
			meta:   []byte(`{"failure_class":"cloud_capacity","failure_hint":"the cloud region is out of capacity for this size; try another size, zone or region (azure RegionalAllocationFailed)","orphan_risk":true}`),
			want: []string{
				"failure_class: cloud_capacity",
				"failure_hint:  the cloud region is out of capacity",
				"gitops_status: (absent",
			},
		},
		{
			name:   "the real #1734 shape names the step",
			errMsg: "ArgoCD install failed: command returned non-zero exit code: exit status 1",
			meta:   []byte(`{"gitops_status":{"mode":"direct","failed_step":"argocd_install","error":"ArgoCD install failed"}}`),
			want: []string{
				"error_message: ArgoCD install failed",
				"gitops_status.failed_step: argocd_install",
			},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := FormatJobFailure(tc.errMsg, tc.meta)
			if strings.TrimSpace(got) == "" {
				t.Fatal("FormatJobFailure returned nothing — a failure report must always say something")
			}
			for _, want := range tc.want {
				if !strings.Contains(got, want) {
					t.Fatalf("FormatJobFailure missing %q:\n%s", want, got)
				}
			}
		})
	}
}

// TestCloudCapacityFailure pins the one question the T2 failure path asks of the metadata: was
// this the cloud running out of room, not the product failing (#9543)?
func TestCloudCapacityFailure(t *testing.T) {
	tests := []struct {
		name     string
		meta     []byte
		want     bool
		wantHint string
	}{
		{"classed by the runner", []byte(`{"failure_class":"cloud_capacity","failure_hint":"try another size"}`), true, "try another size"},
		{"an orphan alone is not capacity", []byte(`{"orphan_risk":true}`), false, ""},
		{"another class is not capacity", []byte(`{"failure_class":"something_else"}`), false, ""},
		{"absent metadata", nil, false, ""},
		{"undecodable metadata", []byte(`{ nope`), false, ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, hint := CloudCapacityFailure(tc.meta)
			if got != tc.want || hint != tc.wantHint {
				t.Errorf("CloudCapacityFailure = %v %q, want %v %q", got, hint, tc.want, tc.wantHint)
			}
		})
	}
}
