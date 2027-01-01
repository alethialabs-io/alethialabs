// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// withService returns the realistic config carrying one image-sourced service of type t. A cron job
// gets a schedule, since it is refused without one.
func withService(t types.ServiceWorkloadType) *types.ProjectConfig {
	c := realisticConfig()
	svc := types.ProjectServiceConfig{
		Name:   "worker",
		Type:   t,
		Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/worker@sha256:" + strings.Repeat("a", 64)},
	}
	if t == types.ServiceWorkloadTypeCronjob {
		svc.Schedule = "*/5 * * * *"
	}
	c.Services = []types.ProjectServiceConfig{svc}
	return c
}

// TestValidateServiceTypesRefusesWhatRendersNothing pins both directions on every cloud: a
// deployment (or an unset type, which renders as one), a job and a cron job are accepted; a
// statefulset is refused with a sentence that names the service and the way out.
func TestValidateServiceTypesRefusesWhatRendersNothing(t *testing.T) {
	for _, cloudName := range []string{"aws", "azure", "gcp", "alibaba", "hetzner", "civo"} {
		p, err := NewCloudProvider(cloudName)
		if err != nil {
			t.Fatalf("NewCloudProvider(%q): %v", cloudName, err)
		}
		for _, wt := range types.AllServiceWorkloadTypes {
			err := validateServices(withService(wt))
			if slices.Contains(RenderedServiceWorkloadTypes, wt) {
				if err != nil {
					t.Errorf("%s refused a %s service: %v", cloudName, wt, err)
				}
				continue
			}
			if err == nil {
				t.Errorf("%s accepted a %s service, which renders nothing", cloudName, wt)
				continue
			}
			if !strings.Contains(err.Error(), `"worker"`) || !strings.Contains(err.Error(), "change its type to deployment") {
				t.Errorf("refusal %q does not name the service and the fix", err)
			}
		}
		if err := validateServices(withService("")); err != nil {
			t.Errorf("%s refused a service with no type, which renders as a deployment: %v", cloudName, err)
		}
		// The provider runs the rule too, not only the helper.
		if err := p.ValidateConfig(withService(types.ServiceWorkloadTypeStatefulset)); err == nil {
			t.Errorf("%s ValidateConfig accepted a statefulset service", cloudName)
		}
	}
	if slices.Contains(RenderedServiceWorkloadTypes, types.ServiceWorkloadTypeStatefulset) {
		t.Error("statefulset is listed as rendered; it stays gated until volumes land (wave 3)")
	}
}

// TestRenderedServiceWorkloadTypesMatchTheRenderer fails the day manifests.FromServices renders a
// type this list still refuses, or stops rendering one it accepts.
func TestRenderedServiceWorkloadTypesMatchTheRenderer(t *testing.T) {
	for _, wt := range types.AllServiceWorkloadTypes {
		svc := withService(wt).Services
		_, skipped, _ := manifests.FromServices(svc, manifests.Options{})
		renders := len(skipped) == 0
		if renders != slices.Contains(RenderedServiceWorkloadTypes, wt) {
			t.Errorf("%s: renderer renders = %v, RenderedServiceWorkloadTypes says %v (skipped: %v)",
				wt, renders, !renders, skipped)
		}
	}
}

// intp returns a pointer to n.
func intp(n int) *int { return &n }

// TestValidateServiceWorkloadRefusesWithTheSharedSentences drives each workload rule once, on the
// refusing side and the accepting side, and requires the sentence the console says (the *Reason
// constants the contract fixture locks to the TypeScript ones).
func TestValidateServiceWorkloadRefusesWithTheSharedSentences(t *testing.T) {
	http := func(path string) *types.ServiceProbe {
		return &types.ServiceProbe{Type: "http", Path: path, Port: 8080}
	}
	cases := []struct {
		name string
		svc  types.ProjectServiceConfig
		want string // "" = accepted
	}{
		{"cron job without schedule", types.ProjectServiceConfig{Type: "cronjob"}, types.ScheduleRequiredReason},
		{"schedule on a deployment", types.ProjectServiceConfig{Type: "deployment", Schedule: "@daily"}, types.ScheduleOnlyCronJobReason},
		{"schedule on a job", types.ProjectServiceConfig{Type: "job", Schedule: "@daily"}, types.ScheduleOnlyCronJobReason},
		{"malformed schedule", types.ProjectServiceConfig{Type: "cronjob", Schedule: "every day"}, types.ScheduleFormatReason},
		{"four-field schedule", types.ProjectServiceConfig{Type: "cronjob", Schedule: "* * * *"}, types.ScheduleFormatReason},
		{"good schedule", types.ProjectServiceConfig{Type: "cronjob", Schedule: "0 3 * * 1-5"}, ""},
		{"macro schedule", types.ProjectServiceConfig{Type: "cronjob", Schedule: "@hourly"}, ""},
		{"over-long cron job name", types.ProjectServiceConfig{Name: strings.Repeat("a", 53), Type: "cronjob", Schedule: "@daily"}, "at most 52 characters"},
		{"52-character cron job name", types.ProjectServiceConfig{Name: strings.Repeat("a", 52), Type: "cronjob", Schedule: "@daily"}, ""},
		{"retries on a deployment", types.ProjectServiceConfig{Retries: intp(3)}, types.RetriesOnlyJobsReason},
		{"retries on a job", types.ProjectServiceConfig{Type: "job", Retries: intp(0)}, ""},
		{"retries out of range", types.ProjectServiceConfig{Type: "job", Retries: intp(11)}, "between 0 and 10"},
		{"readiness on a job", types.ProjectServiceConfig{Type: "job", ReadinessProbe: http("/r")}, types.KeepsRunningOnlyReason},
		{"liveness on a cron job", types.ProjectServiceConfig{Type: "cronjob", Schedule: "@daily", LivenessProbe: http("/l")}, types.KeepsRunningOnlyReason},
		{"budget on a job", types.ProjectServiceConfig{Type: "job", DisruptionBudget: &types.ServiceDisruptionBudget{MaxUnavailable: 1}}, types.KeepsRunningOnlyReason},
		{"autoscale on a job", types.ProjectServiceConfig{Type: "job", Autoscale: &types.ServiceAutoscale{MinReplicas: 1, MaxReplicas: 2, CPUTargetPercent: 70}}, types.KeepsRunningOnlyReason},
		{"budget of 0", types.ProjectServiceConfig{DisruptionBudget: &types.ServiceDisruptionBudget{MaxUnavailable: 0}}, types.DisruptionBudgetZeroReason},
		{"budget of 2", types.ProjectServiceConfig{DisruptionBudget: &types.ServiceDisruptionBudget{MaxUnavailable: 2}}, ""},
		{"autoscale upside down", types.ProjectServiceConfig{Autoscale: &types.ServiceAutoscale{MinReplicas: 4, MaxReplicas: 2, CPUTargetPercent: 70}}, types.AutoscaleRangeReason},
		{"autoscale cpu too low", types.ProjectServiceConfig{Autoscale: &types.ServiceAutoscale{MinReplicas: 1, MaxReplicas: 2, CPUTargetPercent: 5}}, "between 10 and 95"},
		{"sane autoscale", types.ProjectServiceConfig{Autoscale: &types.ServiceAutoscale{MinReplicas: 2, MaxReplicas: 8, CPUTargetPercent: 70}}, ""},
		{"http probe without slash", types.ProjectServiceConfig{ReadinessProbe: http("healthz")}, types.ProbeHTTPPathReason},
		{"http probe with a space", types.ProjectServiceConfig{ReadinessProbe: http("/a b")}, types.ProbeHTTPPathReason},
		{"http probe with a newline", types.ProjectServiceConfig{LivenessProbe: http("/x\nhost: evil")}, types.ProbeHTTPPathReason},
		{"http probe with a query", types.ProjectServiceConfig{ReadinessProbe: http("/healthz?deep=1")}, ""},
		{"probe type", types.ProjectServiceConfig{ReadinessProbe: &types.ServiceProbe{Type: "exec", Port: 1}}, "http or tcp"},
		{"probe port", types.ProjectServiceConfig{ReadinessProbe: &types.ServiceProbe{Type: "tcp", Port: 0}}, "between 1 and 65535"},
		{"probe timing", types.ProjectServiceConfig{LivenessProbe: &types.ServiceProbe{Type: "tcp", Port: 1, PeriodSeconds: intp(0)}}, "between 1 and 3600"},
		{"duplicate port", types.ProjectServiceConfig{Ports: []types.ServicePort{{ContainerPort: 8080}, {ContainerPort: 8080, Protocol: "TCP"}}}, types.PortDuplicateReason},
		{"same number, two protocols", types.ProjectServiceConfig{Ports: []types.ServicePort{{ContainerPort: 53}, {ContainerPort: 53, Protocol: "UDP"}}}, ""},
		{"duplicate port name", types.ProjectServiceConfig{Ports: []types.ServicePort{{Name: "http", ContainerPort: 8080}, {Name: "http", ContainerPort: 9090}}}, types.PortNameDuplicateReason},
		{"later port 80", types.ProjectServiceConfig{Ports: []types.ServicePort{{ContainerPort: 8080}, {ContainerPort: 80}}}, types.PortEightyFirstReason},
		{"first port 80", types.ProjectServiceConfig{Ports: []types.ServicePort{{ContainerPort: 80}, {ContainerPort: 9090}}}, ""},
		{"none of the new fields", types.ProjectServiceConfig{}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.svc.Name == "" {
				tc.svc.Name = "svc"
			}
			err := validateServiceWorkload(tc.svc)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want a refusal containing %q", err, tc.want)
			}
		})
	}
}

// TestRenderedServiceWorkloadTypesMirror holds the console's copy of the list to this one, so the
// inspector, the design validator and the deploy agree on which types run.
func TestRenderedServiceWorkloadTypesMirror(t *testing.T) {
	root := repoRootForCouplings(t)
	if root == "" {
		t.Skip("not in a monorepo checkout")
	}
	src, err := os.ReadFile(filepath.Join(root, "apps/console/lib/validations/service-workload-types.ts"))
	if err != nil {
		t.Fatalf("read the console mirror: %v", err)
	}
	m := regexp.MustCompile(`RENDERED_SERVICE_WORKLOAD_TYPES = \[([^\]]*)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatal("RENDERED_SERVICE_WORKLOAD_TYPES not found in the console mirror")
	}
	var ts []types.ServiceWorkloadType
	for _, q := range regexp.MustCompile(`"([a-z]+)"`).FindAllSubmatch(m[1], -1) {
		ts = append(ts, types.ServiceWorkloadType(q[1]))
	}
	if !slices.Equal(ts, RenderedServiceWorkloadTypes) {
		t.Errorf("console lists %v, core lists %v", ts, RenderedServiceWorkloadTypes)
	}
}
