// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"os/exec"
	"strings"
	"testing"
)

// TestGoldenBucketIsolationPassesOnlyWhenEveryProbeIsDenied pins the verdict table: both probes
// refused passes; a probe that read the bucket, a probe with no outcome, a probe that errored, and a
// missing probe each fail.
func TestGoldenBucketIsolationPassesOnlyWhenEveryProbeIsDenied(t *testing.T) {
	denied := func(p string) goldenIsolationResult {
		return goldenIsolationResult{Probe: p, Outcome: "denied", Detail: "ClientError"}
	}
	if r := judgeGoldenBucketIsolation([]goldenIsolationResult{denied("other-service"), denied("look-alike")}); r.Verdict != goldenPass {
		t.Fatalf("both probes denied must pass, got %s: %s", r.Verdict, r.Why)
	}
	cases := map[string]struct {
		in   []goldenIsolationResult
		want string
	}{
		"other service reads": {[]goldenIsolationResult{{Probe: "other-service", Outcome: "allowed"}, denied("look-alike")}, "other-service probe READ the bucket"},
		"look-alike reads":    {[]goldenIsolationResult{denied("other-service"), {Probe: "look-alike", Outcome: "allowed"}}, "look-alike probe READ the bucket"},
		"no outcome":          {[]goldenIsolationResult{denied("other-service"), {Probe: "look-alike"}}, "look-alike probe did not report"},
		"errored":             {[]goldenIsolationResult{denied("other-service"), {Probe: "look-alike", Outcome: "error", Detail: "EndpointConnectionError"}}, "proves neither"},
		"missing probe":       {[]goldenIsolationResult{denied("other-service")}, "look-alike probe did not report"},
	}
	for name, c := range cases {
		r := judgeGoldenBucketIsolation(c.in)
		if r.Verdict != goldenFail || !strings.Contains(r.Why, c.want) {
			t.Errorf("%s: want FAIL containing %q, got %s: %s", name, c.want, r.Verdict, r.Why)
		}
	}
}

// TestCombineGoldenG8NeedsReachAndIsolation: G8 passes only when the app reached everything AND the
// bucket refused everyone else.
func TestCombineGoldenG8NeedsReachAndIsolation(t *testing.T) {
	pass := goldenJudge("G8", true, "reached", map[string]string{"url": "https://web.example"})
	iso := goldenJudge("G8", true, "isolated", map[string]string{"isolation.look-alike": "denied"})
	fail := goldenJudge("G8", false, "a probe read the bucket", nil)
	if r := combineGoldenG8(pass, iso); r.Verdict != goldenPass || r.Evidence["url"] == "" || r.Evidence["isolation.look-alike"] != "denied" {
		t.Fatalf("reach + isolation must pass with both evidences, got %+v", r)
	}
	if r := combineGoldenG8(pass, fail); r.Verdict != goldenFail || r.Why != "a probe read the bucket" {
		t.Fatalf("a failed isolation must fail G8 with its reason, got %+v", r)
	}
	if r := combineGoldenG8(fail, iso); r.Verdict != goldenFail {
		t.Fatalf("a failed reach must fail G8, got %+v", r)
	}
}

// TestGoldenIsolationLogParsing: exactly one outcome line is an outcome; none or two is not.
func TestGoldenIsolationLogParsing(t *testing.T) {
	r := parseGoldenIsolationLog("look-alike", "noise\ngolden-isolation outcome=denied detail=ClientError\n")
	if r.Outcome != "denied" || r.Detail != "ClientError" {
		t.Fatalf("got %+v", r)
	}
	if r := parseGoldenIsolationLog("look-alike", "Traceback ..."); r.Outcome != "" {
		t.Fatalf("no outcome line must parse as no outcome, got %+v", r)
	}
	two := "golden-isolation outcome=denied detail=a\ngolden-isolation outcome=allowed detail=b\n"
	if r := parseGoldenIsolationLog("look-alike", two); r.Outcome != "" {
		t.Fatalf("two outcome lines must parse as no outcome, got %+v", r)
	}
}

// TestGoldenIsolationPods: the other-service probe runs as the other service's account with web's
// bucket env and no copied annotation; the look-alike probe creates a NEW account carrying web's
// identity annotation. Neither copies anything but the bucket env.
func TestGoldenIsolationPods(t *testing.T) {
	webEnv := map[string]string{"S3_BUCKET": "demo-s3-ue1-production-assets", "AWS_REGION": "us-east-1", "DATABASE_URL": "must-not-be-copied"}
	webSA := map[string]string{"eks.amazonaws.com/role-arn": "arn:aws:iam::111122223333:role/x-bkt-web", "other": "no"}

	other, err := goldenIsolationPodFor("other-service", "default", "img@sha256:abc", "", webEnv, webSA)
	if err != nil {
		t.Fatal(err)
	}
	if other.ServiceAccount != "default" || len(other.Annotations) != 0 || other.Env["DATABASE_URL"] != "" || other.Env["S3_BUCKET"] == "" {
		t.Fatalf("other-service probe: %+v", other)
	}
	m := goldenIsolationPodManifest(other)
	if strings.Contains(m, "kind: ServiceAccount") || !strings.Contains(m, "serviceAccountName: default") {
		t.Fatalf("other-service manifest must run as the other service's account and create none:\n%s", m)
	}

	look, err := goldenIsolationPodFor("look-alike", "default", "img@sha256:abc", "", webEnv, webSA)
	if err != nil {
		t.Fatal(err)
	}
	if look.ServiceAccount != goldenIsolationLookAlikeSA || look.Annotations["eks.amazonaws.com/role-arn"] == "" || look.Annotations["other"] != "" {
		t.Fatalf("look-alike probe: %+v", look)
	}
	m = goldenIsolationPodManifest(look)
	for _, want := range []string{"kind: ServiceAccount", "name: " + goldenIsolationLookAlikeSA, "eks.amazonaws.com/role-arn", "serviceAccountName: " + goldenIsolationLookAlikeSA, "azure.workload.identity/use: \"true\""} {
		if !strings.Contains(m, want) {
			t.Errorf("look-alike manifest lacks %q:\n%s", want, m)
		}
	}

	if _, err := goldenIsolationPodFor("look-alike", "default", "img", "", webEnv, map[string]string{}); err == nil {
		t.Error("a look-alike with no annotation to copy must be refused: it would test nothing")
	}
	if _, err := goldenIsolationPodFor("other-service", "default", "img", "", map[string]string{"AWS_REGION": "x"}, webSA); err == nil {
		t.Error("a probe with no bucket in web's env must be refused: it would test nothing")
	}
}

// TestGoldenIsolationProbeScriptCompiles keeps the inline probe valid Python when a python3 is on the
// machine; the script is what the pod runs, so a syntax error would be an "error" outcome on every run.
func TestGoldenIsolationProbeScriptCompiles(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3 on this machine")
	}
	out, err := exec.Command(py, "-c", "import sys; compile(sys.argv[1], 'probe', 'exec')", goldenIsolationProbeScript).CombinedOutput()
	if err != nil {
		t.Fatalf("the probe script does not compile: %v\n%s", err, out)
	}
}
