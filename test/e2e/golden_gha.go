// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// G-HA — Hetzner's control-plane loss (#10725, GP-D1-12), the PURE half. Untagged like golden.go, so
// the judgement is unit-tested without a cloud.
//
// # What the step does (the driver, run by the golden workflow's Hetzner leg)
//
//  1. Reads the production environment's cluster at the default: list_resources kind=cluster must say
//     control_plane_nodes.count = 3, all healthy, and the plan must have built the API load balancer.
//  2. STOPS one control-plane server (a power-off through the Hetzner API, never a delete: the server,
//     its disk and its etcd member stay; the run powers it back on at the end, and the teardown deletes
//     it with the rest of the cluster).
//  3. Within goldenHADeadline, while the node is off, reads, in this order:
//     · the Kubernetes API through the cluster endpoint (the load balancer): /readyz answers "ok";
//     · Argo CD: every golden Application is Synced and Healthy after a refresh (a sync needs the API,
//     so this is the "Argo CD sync stays up" half, not a cached status);
//     · the app: https://web.<domain>/healthz?deep=1 answers 200 with ok=true (the G8 check);
//     · the cluster record (list_resources kind=cluster, read through the product): control_plane_nodes
//     says count 3, healthy 2 — "2 of 3 control-plane nodes healthy" on the page.
//  4. Powers the server back on.
//
// The judgement below decides PASS or FAIL from those observations. It is recorded as an EXTRA golden
// step (goldenExtraStep): the B18 predicate reads it, and it does not decide the golden verdict.
//
// # Cost
//
// The step adds no resources: the three control-plane servers and the load balancer are what a
// production environment on Hetzner builds by default, so they exist for the whole Hetzner golden run
// already. What G-HA adds is wall time (goldenHADeadline plus the power cycle), billed at the hourly
// rate of the servers and the load balancer that already exist. It runs weekly at most.
package e2e

import (
	"fmt"
	"strings"
	"time"
)

// goldenHADeadline is how long, with one control-plane node stopped, the API, Argo CD and the app have
// to answer. Long enough for etcd to notice the lost member and for the load balancer's health check
// (5 s interval, 3 retries, infra/templates/project/hetzner/api_lb.tf) to take the node out.
const goldenHADeadline = 5 * time.Minute

// goldenHAObservation is what G-HA read while one control-plane node was stopped.
type goldenHAObservation struct {
	// Before the stop: the cluster record's control-plane count and healthy count, and whether the
	// plan built the API load balancer.
	CountBefore, HealthyBefore int
	APILoadBalancer            bool
	// StoppedServer is the name of the server that was powered off ("" when none was).
	StoppedServer string
	// During the stop.
	APIReadyz       string // the body of /readyz through the cluster endpoint
	APIThroughLB    bool   // the endpoint read was the load balancer's address
	ArgoApps        []goldenApp
	ArgoServices    []string
	AppStatusCode   int
	AppOK           bool
	CountDuring     int // list_resources control_plane_nodes.count
	HealthyDuring   int // list_resources control_plane_nodes.healthy
	PageSentence    string
	WithinDeadline  bool
	RestoredAfter   bool // the server was powered back on
	ObservedElapsed time.Duration
}

// judgeGoldenGHA passes when a three-node control plane behind the load balancer lost one node and the
// API, Argo CD sync and the app stayed up, while the product said 2 of 3 control-plane nodes healthy.
func judgeGoldenGHA(o goldenHAObservation) goldenStepResult {
	ev := map[string]string{
		"control_plane_before": fmt.Sprintf("%d/%d healthy", o.HealthyBefore, o.CountBefore),
		"control_plane_during": fmt.Sprintf("%d/%d healthy", o.HealthyDuring, o.CountDuring),
		"stopped_server":       o.StoppedServer,
		"elapsed":              o.ObservedElapsed.Round(time.Second).String(),
	}
	var bad []string
	if o.CountBefore != 3 || o.HealthyBefore != 3 {
		bad = append(bad, fmt.Sprintf("before the stop the cluster record said %d of %d control-plane nodes healthy, want 3 of 3 (a production environment at the default)", o.HealthyBefore, o.CountBefore))
	}
	if !o.APILoadBalancer {
		bad = append(bad, "the plan built no API load balancer")
	}
	if o.StoppedServer == "" {
		bad = append(bad, "no control-plane node was stopped")
	}
	if strings.TrimSpace(o.APIReadyz) != "ok" {
		bad = append(bad, fmt.Sprintf("the Kubernetes API did not answer /readyz=ok with a node stopped (got %q)", truncateGHA(o.APIReadyz)))
	}
	if !o.APIThroughLB {
		bad = append(bad, "the API was not read through the load balancer's address")
	}
	if r := judgeGoldenG7(o.ArgoApps, o.ArgoServices); r.Verdict != goldenPass {
		bad = append(bad, "Argo CD with a node stopped: "+r.Why)
	}
	if o.AppStatusCode != 200 || !o.AppOK {
		bad = append(bad, fmt.Sprintf("the app's health page answered %d ok=%v with a node stopped, want 200 ok=true", o.AppStatusCode, o.AppOK))
	}
	if o.CountDuring != 3 || o.HealthyDuring != 2 {
		bad = append(bad, fmt.Sprintf("with a node stopped the cluster record said %d of %d control-plane nodes healthy, want 2 of 3", o.HealthyDuring, o.CountDuring))
	}
	if !strings.Contains(o.PageSentence, "2 of 3 control-plane nodes healthy") {
		bad = append(bad, fmt.Sprintf("the cluster page did not say \"2 of 3 control-plane nodes healthy\" (got %q)", truncateGHA(o.PageSentence)))
	}
	if !o.WithinDeadline {
		bad = append(bad, fmt.Sprintf("not all of the above held within %s", goldenHADeadline))
	}
	if !o.RestoredAfter {
		bad = append(bad, "the stopped server was not powered back on")
	}
	if len(bad) > 0 {
		return goldenJudge("G-HA", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G-HA", true, "one of three control-plane nodes stopped: the API (through the load balancer), Argo CD sync and the app stayed up, and the cluster page said 2 of 3 control-plane nodes healthy", ev)
}

// truncateGHA keeps an observed string short enough for a summary line.
func truncateGHA(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 120 {
		return s[:120] + "…"
	}
	return s
}
