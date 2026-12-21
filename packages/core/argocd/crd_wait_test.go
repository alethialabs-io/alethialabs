// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

const (
	karpenterNodeClassCRD = "ec2nodeclasses.karpenter.k8s.aws"
	karpenterNodePoolCRD  = "nodepools.karpenter.sh"
)

func crdNotFound(crd string) string {
	return `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "` + crd + `" not found`
}

// TestAwaitCRDsEstablishedWaitsForEveryCRDInOrder drives the poll to its natural end on state, not on
// a clock: the first CRD is NotFound twice and then Established, the second is Established at once.
// Every CRD must be asked about, in the order given, and the wait must return nil only after both.
func TestAwaitCRDsEstablishedWaitsForEveryCRDInOrder(t *testing.T) {
	stub := newKubectlStub(t, 0, stubRule{
		Match:  "crd/" + karpenterNodeClassCRD,
		Stdout: crdNotFound(karpenterNodeClassCRD),
		Exit:   1,
		Then: []stubAnswer{
			{Stdout: crdNotFound(karpenterNodeClassCRD), Exit: 1},
			{Stdout: "condition met", Exit: 0},
		},
	})
	var stdout bytes.Buffer
	err := AwaitCRDsEstablished(context.Background(), []string{karpenterNodeClassCRD, karpenterNodePoolCRD},
		time.Now().Add(time.Minute), time.Millisecond, &stdout)
	if err != nil {
		t.Fatalf("AwaitCRDsEstablished() = %v, want nil", err)
	}
	var asked []string
	for _, c := range stub.calls() {
		if strings.Contains(c, "wait --for=condition=established") {
			asked = append(asked, c[strings.LastIndex(c, "crd/")+4:])
		}
	}
	want := []string{karpenterNodeClassCRD, karpenterNodeClassCRD, karpenterNodeClassCRD, karpenterNodePoolCRD}
	if strings.Join(asked, ",") != strings.Join(want, ",") {
		t.Fatalf("CRDs asked about = %v, want %v (in order, the first until it established)", asked, want)
	}
	if !strings.Contains(stdout.String(), "isn't Established yet (attempt 1) — not created yet") {
		t.Errorf("the poll never said what it was waiting for:\n%s", stdout.String())
	}
	for _, crd := range []string{karpenterNodeClassCRD, karpenterNodePoolCRD} {
		if !strings.Contains(stdout.String(), "✓ "+crd+" is Established.") {
			t.Errorf("no confirmation for %s:\n%s", crd, stdout.String())
		}
	}
}

// TestAwaitCRDsEstablishedDoesNotStreamKubectlsNotFound is #9661 item 2: on a fresh cluster the first
// polls are `Error from server (NotFound)`, the EXPECTED state of a CRD being installed, and printing
// kubectl's raw line made a healthy wait read as a failure in the job log.
func TestAwaitCRDsEstablishedDoesNotStreamKubectlsNotFound(t *testing.T) {
	newKubectlStub(t, 0, stubRule{
		Match:  "wait --for=condition=established",
		Stdout: crdNotFound(clusterSecretStoreCRD),
		Exit:   1,
		Then:   []stubAnswer{{Stdout: "condition met", Exit: 0}},
	})
	var stdout bytes.Buffer
	if err := AwaitCRDsEstablished(context.Background(), []string{clusterSecretStoreCRD},
		time.Now().Add(time.Minute), time.Millisecond, &stdout); err != nil {
		t.Fatalf("AwaitCRDsEstablished() = %v, want nil", err)
	}
	if strings.Contains(stdout.String(), "Error from server") {
		t.Errorf("kubectl's NotFound reached the log as if it were a failure:\n%s", stdout.String())
	}
}

// TestAwaitCRDsEstablishedTimesOutWithTheCRDNamed is the deadline branch: a CRD that never appears
// returns ErrCRDNotEstablished naming it and its last state — never nil, never a hang.
func TestAwaitCRDsEstablishedTimesOutWithTheCRDNamed(t *testing.T) {
	newKubectlStub(t, 0, stubRule{
		Match:  "wait --for=condition=established",
		Stdout: crdNotFound(karpenterNodePoolCRD),
		Exit:   1,
	})
	var stdout bytes.Buffer
	// A deadline shorter than one poll: the wait must give up after the first answer rather than
	// sleep past the deadline.
	err := AwaitCRDsEstablished(context.Background(), []string{karpenterNodePoolCRD},
		time.Now().Add(50*time.Millisecond), time.Hour, &stdout)
	if !errors.Is(err, ErrCRDNotEstablished) {
		t.Fatalf("AwaitCRDsEstablished() = %v, want ErrCRDNotEstablished", err)
	}
	if !strings.Contains(err.Error(), karpenterNodePoolCRD) || !strings.Contains(err.Error(), "not created yet") {
		t.Errorf("the timeout does not name the CRD and its state: %v", err)
	}
}

// TestAwaitCRDsEstablishedReturnsAtOnceWhenItCannotAsk: an RBAC refusal is not a race. Re-asking it
// on the deadline would only delay the error, so it returns ErrCRDWaitUnanswerable with kubectl's
// reason after ONE call.
func TestAwaitCRDsEstablishedReturnsAtOnceWhenItCannotAsk(t *testing.T) {
	stub := newKubectlStub(t, 0, stubRule{
		Match:  "wait --for=condition=established",
		Stdout: `Error from server (Forbidden): customresourcedefinitions.apiextensions.k8s.io is forbidden`,
		Exit:   1,
	})
	err := AwaitCRDsEstablished(context.Background(), []string{karpenterNodePoolCRD},
		time.Now().Add(time.Hour), time.Hour, &bytes.Buffer{})
	if !errors.Is(err, ErrCRDWaitUnanswerable) {
		t.Fatalf("AwaitCRDsEstablished() = %v, want ErrCRDWaitUnanswerable", err)
	}
	if !strings.Contains(err.Error(), "(Forbidden)") {
		t.Errorf("the error does not carry kubectl's reason: %v", err)
	}
	if n := len(stub.calls()); n != 1 {
		t.Errorf("an unanswerable wait was asked %d times, want 1: %v", n, stub.calls())
	}
}

// TestAwaitCRDsEstablishedStopsOnACancelledJob: a cancelled job must not issue another kubectl call.
func TestAwaitCRDsEstablishedStopsOnACancelledJob(t *testing.T) {
	stub := newKubectlStub(t, 0)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := AwaitCRDsEstablished(ctx, []string{karpenterNodePoolCRD}, time.Now().Add(time.Hour), time.Hour, &bytes.Buffer{})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("AwaitCRDsEstablished() = %v, want context.Canceled", err)
	}
	if len(stub.calls()) != 0 {
		t.Errorf("a cancelled wait still called kubectl: %v", stub.calls())
	}
}

// TestCRDPollTimeoutNeverOverrunsTheDeadline: each kubectl wait is bounded by what is left of the
// shared deadline, so a CRD that exists but never establishes cannot add kubectl's own two minutes.
func TestCRDPollTimeoutNeverOverrunsTheDeadline(t *testing.T) {
	if got := crdPollTimeout(time.Now().Add(time.Hour)); got != crdEstablishTimeout {
		t.Errorf("far deadline: got %s, want the per-call cap %s", got, crdEstablishTimeout)
	}
	if got := crdPollTimeout(time.Now().Add(30 * time.Second)); got > 30*time.Second || got < 29*time.Second {
		t.Errorf("30s left: got %s, want ~30s", got)
	}
	if got := crdPollTimeout(time.Now().Add(-time.Minute)); got != time.Second {
		t.Errorf("past deadline: got %s, want the 1s floor", got)
	}
}

// TestDescribeApplicationReportsWhatArgoCDSays: the CRD timeout carries the Application's own state,
// and an unreadable Application says so rather than reading as nothing.
func TestDescribeApplicationReportsWhatArgoCDSays(t *testing.T) {
	newKubectlStub(t, 0, stubRule{
		Match:  "get application karpenter -n argocd",
		Stdout: "sync=Unknown health=Missing operation=: conditions=failed to resolve revision 1.14.0",
	})
	if got := DescribeApplication("karpenter"); !strings.Contains(got, "failed to resolve revision") {
		t.Errorf("DescribeApplication() = %q, want the Application's condition", got)
	}

	newKubectlStub(t, 0, stubRule{
		Match:  "get application",
		Stdout: `Error from server (NotFound): applications.argoproj.io "karpenter" not found`,
		Exit:   1,
	})
	if got := DescribeApplication("karpenter"); !strings.Contains(got, "could not be read") || !strings.Contains(got, "(NotFound)") {
		t.Errorf("DescribeApplication() on a missing Application = %q, want it to say it could not be read and why", got)
	}
	if got := DescribeApplication("karpenter; rm -rf /"); !strings.Contains(got, "refusing") {
		t.Errorf("a name that is not a k8s name reached kubectl: %q", got)
	}
}

// TestCleanupTreatsAnUnservedKindAsNothingToRemove is #9661 item 3: on a cluster that never installed
// cert-manager (or external-secrets) there is no ClusterIssuer (ClusterSecretStore) kind, and
// `kubectl delete` of it fails with "the server doesn't have a resource type". No CRD means no stale
// object, so that is success — not the warning every cluster-only deploy used to log.
func TestCleanupTreatsAnUnservedKindAsNothingToRemove(t *testing.T) {
	newKubectlStub(t, 0,
		stubRule{Match: "delete clusterissuer", Stdout: `error: the server doesn't have a resource type "clusterissuer"`, Exit: 1},
		stubRule{Match: "delete clustersecretstore", Stdout: `error: the server doesn't have a resource type "clustersecretstore"`, Exit: 1},
	)
	var stdout, stderr bytes.Buffer
	warnings := CleanupSkippedInfraServices(&InfraFacts{Provider: "aws"}, &stdout, &stderr)
	if len(warnings) != 0 {
		t.Errorf("an unserved kind produced warnings: %v", warnings)
	}
	if strings.Contains(stderr.String(), "could not remove") {
		t.Errorf("an unserved kind was logged as a failed removal:\n%s", stderr.String())
	}
}

// TestCleanupReturnsARealFailureAsAWarning: a delete that fails for any other reason is still a
// warning, and it is RETURNED (for the deploy's warning list), not only logged.
func TestCleanupReturnsARealFailureAsAWarning(t *testing.T) {
	newKubectlStub(t, 0, stubRule{
		Match:  "delete clusterissuer",
		Stdout: `Error from server (Forbidden): clusterissuers.cert-manager.io "letsencrypt-prod" is forbidden`,
		Exit:   1,
	})
	var stdout, stderr bytes.Buffer
	warnings := CleanupSkippedInfraServices(&InfraFacts{Provider: "aws"}, &stdout, &stderr)
	if len(warnings) != 1 || !strings.Contains(warnings[0], "could not remove stale cert-manager ClusterIssuer") {
		t.Fatalf("warnings = %v, want exactly the ClusterIssuer removal failure", warnings)
	}
	if !strings.Contains(stderr.String(), "(Forbidden)") {
		t.Errorf("kubectl's reason for a real failure was swallowed:\n%s", stderr.String())
	}
}

// ociRepoRe, ociChartRe and ociPathRe read a template document's OCI source: its repoURL, a chart: field
// beside it, and its path.
var (
	ociRepoRe  = regexp.MustCompile(`(?m)^\s*repoURL:\s*"?oci://(\S+?)"?\s*$`)
	ociChartRe = regexp.MustCompile(`(?m)^\s*chart:\s*\S`)
	ociPathRe  = regexp.MustCompile(`(?m)^\s*path:\s*"?\."?\s*$`)
)

// TestOCISourcesNameTheChartInTheRepoURL is the guard for #9661 item 1's root cause. ArgoCD 3.x
// (the pinned v3.3.9) reads any `oci://` repoURL as the ARTIFACT itself — ApplicationSource.IsOCI is
// a prefix test, and reposerver/repository.go takes the OCI branch before it looks at `chart:` — so
// `repoURL: oci://public.ecr.aws/karpenter` + `chart: karpenter` pulled public.ecr.aws/karpenter:1.14.0,
// which does not exist. The Application never synced, Karpenter's CRDs never appeared, and the node
// class apply could never succeed. test/e2e/t2_templates_oci.go guards the starter templates' add-ons
// against the same shape; nothing guarded the infra Applications this package renders.
//
// Read over every template file, not a list of known ones, so a new oci:// Application is covered
// the day it is added.
func TestOCISourcesNameTheChartInTheRepoURL(t *testing.T) {
	seen := 0
	err := filepath.WalkDir(templatesDir(t), func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".yaml") {
			return err
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, doc := range strings.Split(string(body), "\n---") {
			m := ociRepoRe.FindStringSubmatch(doc)
			if m == nil {
				continue
			}
			seen++
			if ociChartRe.MatchString(doc) {
				t.Errorf("%s: sets `chart:` beside repoURL oci://%s — ArgoCD 3.x ignores it and pulls the repoURL as the artifact; name the chart in the repoURL and set `path: .`", path, m[1])
			}
			if !ociPathRe.MatchString(doc) {
				t.Errorf("%s: an oci:// source (oci://%s) without `path: .` — ArgoCD requires it for an OCI Helm chart", path, m[1])
			}
			if strings.Count(strings.TrimSuffix(m[1], "/"), "/") < 1 {
				t.Errorf("%s: oci://%s names a registry, not a chart repository", path, m[1])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// The two that exist today. A guard that matched nothing would pass for the wrong reason.
	if seen < 2 {
		t.Fatalf("found %d oci:// sources in the templates, want at least 2 (karpenter, ingress-azure) — the matcher no longer reads them", seen)
	}
}
