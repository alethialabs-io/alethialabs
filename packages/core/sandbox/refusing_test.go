// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"strings"
	"testing"
)

// TestRefusing_NeverRunsTheJob pins the whole contract of the Refusing backend: every Run returns
// its reason, naming the job, and the job is never called — whatever the spec asks for.
func TestRefusing_NeverRunsTheJob(t *testing.T) {
	r := Refusing{Reason: "no container engine on this hosted runner"}
	for _, spec := range []Spec{
		{Kind: "deploy", JobID: "j-1"},
		{Kind: "plan", JobID: "j-2", Trusted: true},
		{Kind: "chart_scan", JobID: "j-3", NoEgress: true},
	} {
		err := r.Run(context.Background(), spec, func(context.Context) error {
			t.Fatalf("Refusing ran the %s job", spec.Kind)
			return nil
		})
		if err == nil {
			t.Fatalf("Refusing returned nil for %s", spec.Kind)
		}
		for _, want := range []string{spec.Kind, spec.JobID, r.Reason} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("refusal %q does not name %q", err, want)
			}
		}
	}
}
