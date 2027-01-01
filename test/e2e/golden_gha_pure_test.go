// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// passingGHA is a G-HA observation where everything held.
func passingGHA() goldenHAObservation {
	return goldenHAObservation{
		CountBefore: 3, HealthyBefore: 3, APILoadBalancer: true,
		StoppedServer: "golden-prod-cp-2",
		APIReadyz:     "ok", APIThroughLB: true,
		ArgoApps:      []goldenApp{{Name: "golden-web", Service: "web", Health: "Healthy", Sync: "Synced"}},
		ArgoServices:  []string{"web"},
		AppStatusCode: 200, AppOK: true,
		CountDuring: 3, HealthyDuring: 2,
		PageSentence:    "2 of 3 control-plane nodes healthy",
		WithinDeadline:  true,
		RestoredAfter:   true,
		ObservedElapsed: 90 * time.Second,
	}
}

// TestJudgeGoldenGHA_Passes: the whole claim held.
func TestJudgeGoldenGHA_Passes(t *testing.T) {
	r := judgeGoldenGHA(passingGHA())
	if r.Verdict != goldenPass || r.ID != "G-HA" {
		t.Fatalf("got %s %s: %s", r.ID, r.Verdict, r.Why)
	}
	if r.Evidence["control_plane_during"] != "2/3 healthy" {
		t.Errorf("evidence = %v", r.Evidence)
	}
}

// TestJudgeGoldenGHA_EachClaimCanFail: every part of the claim fails the step on its own, with a
// reason naming it.
func TestJudgeGoldenGHA_EachClaimCanFail(t *testing.T) {
	cases := map[string]struct {
		mutate func(*goldenHAObservation)
		want   string
	}{
		"one node built":     {func(o *goldenHAObservation) { o.CountBefore, o.HealthyBefore = 1, 1 }, "want 3 of 3"},
		"no load balancer":   {func(o *goldenHAObservation) { o.APILoadBalancer = false }, "no API load balancer"},
		"nothing stopped":    {func(o *goldenHAObservation) { o.StoppedServer = "" }, "no control-plane node was stopped"},
		"API down":           {func(o *goldenHAObservation) { o.APIReadyz = "" }, "/readyz"},
		"API around the LB":  {func(o *goldenHAObservation) { o.APIThroughLB = false }, "load balancer's address"},
		"Argo out of sync":   {func(o *goldenHAObservation) { o.ArgoApps[0].Sync = "OutOfSync" }, "Argo CD"},
		"app down":           {func(o *goldenHAObservation) { o.AppStatusCode = 503 }, "health page"},
		"record says 3 of 3": {func(o *goldenHAObservation) { o.HealthyDuring = 3 }, "want 2 of 3"},
		"page silent":        {func(o *goldenHAObservation) { o.PageSentence = "" }, "cluster page"},
		"too slow":           {func(o *goldenHAObservation) { o.WithinDeadline = false }, "within"},
		"left powered off":   {func(o *goldenHAObservation) { o.RestoredAfter = false }, "powered back on"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			o := passingGHA()
			tc.mutate(&o)
			r := judgeGoldenGHA(o)
			if r.Verdict != goldenFail || !strings.Contains(r.Why, tc.want) {
				t.Errorf("got %s %q, want FAIL naming %q", r.Verdict, r.Why, tc.want)
			}
		})
	}
}

// TestGoldenGHAIsAnExtraStep: G-HA is recorded beside the required steps and read by B18; it does not
// decide the golden verdict.
func TestGoldenGHAIsAnExtraStep(t *testing.T) {
	if !goldenExtraStep("G-HA") {
		t.Fatal("G-HA must be an extra golden step")
	}
	if goldenStepByID("G-HA") != nil {
		t.Fatal("G-HA must not be a required golden step")
	}
}

// TestGoldenGHAPageSentenceMatchesTheConsole: the sentence the judge looks for is the console's, so a
// rewording of the page fails here, not on a cloud run.
func TestGoldenGHAPageSentenceMatchesTheConsole(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "apps", "console", "i18n", "messages", "en", "environments.json"))
	if err != nil {
		t.Fatalf("read the console's English messages: %v", err)
	}
	var msgs struct {
		Clusters struct {
			Detail map[string]string `json:"detail"`
		} `json:"clusters"`
	}
	if err := json.Unmarshal(raw, &msgs); err != nil {
		t.Fatalf("parse the console's English messages: %v", err)
	}
	tpl := msgs.Clusters.Detail["controlPlaneNodes"]
	got := strings.NewReplacer("{healthy}", "2", "{count}", "3").Replace(tpl)
	if got != "2 of 3 control-plane nodes healthy" {
		t.Errorf("clusters.detail.controlPlaneNodes renders %q; the G-HA judge looks for \"2 of 3 control-plane nodes healthy\"", got)
	}
}
