// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"slices"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The service-type gate, in its own file so the lane that renders job, cronjob and statefulset
// (RUN-WORKLOADS) lifts it by editing this file and its test alone. validateServices (validate.go)
// calls it on every cloud.

// RenderedServiceWorkloadTypes are the workload types manifests.FromServices has a template for.
// statefulset is the one value of the enum still skipped at render time ("has no manifest template
// yet"); it arrives with volumes (DECISIONS A-41, wave 3). The console mirrors this list
// (apps/console/lib/validations/service-workload-types.ts) and TestRenderedServiceWorkloadTypesMirror
// holds the two together.
var RenderedServiceWorkloadTypes = []types.ServiceWorkloadType{
	types.ServiceWorkloadTypeDeployment, types.ServiceWorkloadTypeJob, types.ServiceWorkloadTypeCronjob,
}

// validateServiceTypes refuses a service whose workload type renders nothing (statefulset today),
// then each service's workload fields (validateServiceWorkload). An empty type is a deployment: the
// column defaults to it and FromServices renders "" as one.
func validateServiceTypes(config *types.ProjectConfig) error {
	for _, s := range config.Services {
		if s.Type == "" || slices.Contains(RenderedServiceWorkloadTypes, s.Type) {
			continue
		}
		return configError(
			fmt.Sprintf("service %q's type", s.Name), s.Type,
			"Alethia renders Deployment, Job and CronJob workloads, not StatefulSet yet, so this service would not run; "+
				"change its type to deployment")
	}
	for _, s := range config.Services {
		if err := validateServiceWorkload(s); err != nil {
			return err
		}
	}
	return nil
}

// validateServiceWorkload holds the workload fields of the design contract (#10680, rendered by
// #10681) to the rules the console's refineServiceContract and field schemas apply, with the same
// sentences (the *Reason constants in types, which the contract fixture locks to the TypeScript
// ones). The console refuses these first; this is the same rule at the deploy, for a design that
// reached the runner by any other path.
func validateServiceWorkload(s types.ProjectServiceConfig) error {
	field := func(key string) string { return fmt.Sprintf("service %q's %s", s.Name, key) }
	kind := s.Type
	if kind == "" {
		kind = types.ServiceWorkloadTypeDeployment
	}
	scheduled := kind == types.ServiceWorkloadTypeCronjob
	runToCompletion := scheduled || kind == types.ServiceWorkloadTypeJob

	if err := validateServicePorts(s, field); err != nil {
		return err
	}
	switch {
	case scheduled && s.Schedule == "":
		return configError(field("schedule"), "empty", types.ScheduleRequiredReason)
	case !scheduled && s.Schedule != "":
		return configError(field("schedule"), fmt.Sprintf("%q", s.Schedule), types.ScheduleOnlyCronJobReason)
	case s.Schedule != "" && !manifests.IsValidCronSchedule(s.Schedule):
		return configError(field("schedule"), fmt.Sprintf("%q", s.Schedule), types.ScheduleFormatReason)
	}
	if scheduled {
		if n := len(manifests.RenderedName(s.Name)); n > manifests.CronJobNameMaxLen {
			return configError(field("name"), fmt.Sprintf("%d characters once rendered", n),
				fmt.Sprintf("a cron job's name can be at most %d characters, because each Job it starts adds 11 to it", manifests.CronJobNameMaxLen))
		}
	}
	if s.Retries != nil {
		if !runToCompletion {
			return configError(field("retries"), *s.Retries, types.RetriesOnlyJobsReason)
		}
		if *s.Retries < 0 || *s.Retries > 10 {
			return configError(field("retries"), *s.Retries, "retries must be between 0 and 10")
		}
	}
	if runToCompletion {
		for _, f := range []struct {
			key string
			set bool
		}{
			{"readiness_probe", s.ReadinessProbe != nil},
			{"liveness_probe", s.LivenessProbe != nil},
			{"disruption_budget", s.DisruptionBudget != nil},
			{"autoscale", s.Autoscale != nil},
		} {
			if f.set {
				return configError(field(f.key), "set", types.KeepsRunningOnlyReason)
			}
		}
	}
	if err := validateSplitProbe(field("readiness_probe"), s.ReadinessProbe); err != nil {
		return err
	}
	if err := validateSplitProbe(field("liveness_probe"), s.LivenessProbe); err != nil {
		return err
	}
	if b := s.DisruptionBudget; b != nil {
		if b.MaxUnavailable == 0 {
			return configError(field("disruption_budget.max_unavailable"), 0, types.DisruptionBudgetZeroReason)
		}
		if b.MaxUnavailable < 0 || b.MaxUnavailable > 100 {
			return configError(field("disruption_budget.max_unavailable"), b.MaxUnavailable, "it must be between 1 and 100")
		}
	}
	if a := s.Autoscale; a != nil {
		switch {
		case a.MinReplicas < 1 || a.MinReplicas > 100:
			return configError(field("autoscale.min_replicas"), a.MinReplicas, "it must be between 1 and 100")
		case a.MaxReplicas < 1 || a.MaxReplicas > 100:
			return configError(field("autoscale.max_replicas"), a.MaxReplicas, "it must be between 1 and 100")
		case a.CPUTargetPercent < 10 || a.CPUTargetPercent > 95:
			return configError(field("autoscale.cpu_target_percent"), a.CPUTargetPercent, "it must be between 10 and 95")
		case a.MaxReplicas < a.MinReplicas:
			return configError(field("autoscale.max_replicas"), a.MaxReplicas, types.AutoscaleRangeReason)
		}
	}
	return nil
}

// validateSplitProbe holds a readiness or liveness probe to the console's probe schema: http or tcp,
// an HTTP path that starts with / and holds only URL path characters (path and port are the only
// things a design says about where the kubelet connects — there is no host field, so a probe cannot
// be pointed anywhere but the pod), a port, and timings in range.
func validateSplitProbe(field string, p *types.ServiceProbe) error {
	if p == nil {
		return nil
	}
	if p.Type != "http" && p.Type != "tcp" {
		return configError(field+".type", fmt.Sprintf("%q", p.Type), "it must be http or tcp")
	}
	if p.Type == "http" && !manifests.IsValidProbePath(p.Path) {
		return configError(field+".path", fmt.Sprintf("%q", p.Path), types.ProbeHTTPPathReason)
	}
	if p.Port < 1 || p.Port > 65535 {
		return configError(field+".port", p.Port, "it must be between 1 and 65535")
	}
	for _, v := range []struct {
		name     string
		val      *int
		min, max int
	}{
		{"initial_delay_seconds", p.InitialDelaySeconds, 0, 3600},
		{"period_seconds", p.PeriodSeconds, 1, 3600},
		{"failure_threshold", p.FailureThreshold, 1, 100},
	} {
		if v.val != nil && (*v.val < v.min || *v.val > v.max) {
			return configError(field+"."+v.name, *v.val, fmt.Sprintf("it must be between %d and %d", v.min, v.max))
		}
	}
	return nil
}

// validateServicePorts refuses the port lists the renderer could not write as the design means them:
// the same number and protocol twice, the same name twice, and port 80 anywhere but first (the
// Service answers on 80 for the FIRST port, so a later port 80 would collide with it).
func validateServicePorts(s types.ProjectServiceConfig, field func(string) string) error {
	seen := map[string]bool{}
	names := map[string]bool{}
	for i, p := range s.Ports {
		proto := "TCP"
		if p.Protocol == "UDP" {
			proto = "UDP"
		}
		key := fmt.Sprintf("%d/%s", p.ContainerPort, proto)
		if seen[key] {
			return configError(field(fmt.Sprintf("ports[%d]", i)), p.ContainerPort, types.PortDuplicateReason)
		}
		seen[key] = true
		if p.Name != "" {
			if names[p.Name] {
				return configError(field(fmt.Sprintf("ports[%d].name", i)), fmt.Sprintf("%q", p.Name), types.PortNameDuplicateReason)
			}
			names[p.Name] = true
		}
		if i > 0 && p.ContainerPort == 80 {
			return configError(field(fmt.Sprintf("ports[%d]", i)), 80, types.PortEightyFirstReason)
		}
	}
	return nil
}
