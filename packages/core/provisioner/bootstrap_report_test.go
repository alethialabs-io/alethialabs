// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
)

// TestBootstrapReportClassifiesTheResult is the result half of #9678: a deploy whose bootstrap left
// Karpenter with no NodePool ended SUCCESS. A REQUIRED failure must make Err non-nil and name the
// step; an OPTIONAL one must not fail the job but must reach the warning list; a step that worked
// says nothing.
func TestBootstrapReportClassifiesTheResult(t *testing.T) {
	t.Run("all steps worked", func(t *testing.T) {
		var r bootstrapReport
		r.record("external-secrets store", false, nil)
		r.record("Karpenter node class", true, nil)
		r.warn("", "  ")
		if err := r.Err(); err != nil {
			t.Errorf("Err() = %v, want nil", err)
		}
		if w := r.Warnings(); len(w) != 0 {
			t.Errorf("Warnings() = %v, want none", w)
		}
	})

	t.Run("an optional failure is a warning, not a failed job", func(t *testing.T) {
		var r bootstrapReport
		r.record("cert-manager ClusterIssuer not applied", false, errors.New("webhook not ready"))
		r.warn("could not remove stale ClusterSecretStore secretstore-gcp: forbidden")
		if err := r.Err(); err != nil {
			t.Errorf("an optional failure failed the job: %v", err)
		}
		w := r.Warnings()
		if len(w) != 2 || !strings.Contains(w[0], "cert-manager ClusterIssuer not applied: webhook not ready") ||
			!strings.Contains(w[1], "secretstore-gcp") {
			t.Errorf("Warnings() = %v, want the issuer failure then the reaper's sentence", w)
		}
	})

	t.Run("a required failure fails the job and names every such step", func(t *testing.T) {
		var r bootstrapReport
		r.record("external-secrets store", false, errors.New("slow webhook"))
		r.record("Karpenter EC2NodeClass/NodePool not applied", true, errors.New("CRD not Established"))
		r.record("another required step", true, errors.New("boom"))
		err := r.Err()
		if err == nil {
			t.Fatal("Err() = nil after a required step failed — the deploy would report SUCCESS")
		}
		for _, want := range []string{"2 required bootstrap step(s) failed", "Karpenter EC2NodeClass/NodePool not applied: CRD not Established", "another required step: boom"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("Err() = %q, missing %q", err, want)
			}
		}
		if strings.Contains(err.Error(), "slow webhook") {
			t.Errorf("an optional failure was folded into the job's failure: %v", err)
		}
		// The failed deploy's warning list leads with what failed it, so a console reading only the
		// warnings still shows why.
		w := r.Warnings()
		if len(w) != 3 || !strings.HasPrefix(w[0], "Karpenter") || !strings.HasPrefix(w[2], "external-secrets store") {
			t.Errorf("Warnings() = %v, want the required failures first, then the optional one", w)
		}
	})
}

// karpenterKubectl installs a recording kubectl whose `wait` and `get application` answers are
// given, and whose apply succeeds. It returns the call log's path.
func karpenterKubectl(t *testing.T, waitBody string, waitExit int, appBody string) string {
	t.Helper()
	dir := t.TempDir()
	log := filepath.Join(dir, "calls.log")
	script := "#!/bin/sh\nprintf '%s\\n' \"$*\" >> " + log + "\n" +
		"case \"$*\" in\n" +
		"  *'wait --for=condition=established'*) printf '%s' '" + waitBody + "'; exit " + strconv.Itoa(waitExit) + ";;\n" +
		"  *'get application karpenter'*) printf '%s' '" + appBody + "'; exit 0;;\n" +
		"esac\nexit 0\n"
	provStubTool(t, "kubectl", script)
	return log
}

// readCalls returns the recorded kubectl invocations in order.
func readCalls(t *testing.T, log string) []string {
	t.Helper()
	b, err := os.ReadFile(log)
	if err != nil {
		return nil
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

// TestKarpenterNodeClassWaitsForItsCRDsBeforeApplying is #9678 item 1's ordering: the CRs are
// applied only after BOTH CRDs that serve their kinds were confirmed Established — never raced
// against the ArgoCD sync that installs them.
func TestKarpenterNodeClassWaitsForItsCRDsBeforeApplying(t *testing.T) {
	log := karpenterKubectl(t, "condition met", 0, "")
	orig := deleteKarpenterNodePool
	t.Cleanup(func() { deleteKarpenterNodePool = orig })
	deleteKarpenterNodePool = func(string, io.Writer, io.Writer) error { return nil }

	if err := applyKarpenterNodeClass(context.Background(), provKarpenterOutputs(),
		&argocd.InfraFacts{Provider: "aws", EnableKarpenter: true}, io.Discard, io.Discard); err != nil {
		t.Fatalf("applyKarpenterNodeClass() = %v, want nil", err)
	}
	calls := readCalls(t, log)
	idx := func(sub string) int {
		for i, c := range calls {
			if strings.Contains(c, sub) {
				return i
			}
		}
		return -1
	}
	nodeClass, nodePool, apply := idx("crd/ec2nodeclasses.karpenter.k8s.aws"), idx("crd/nodepools.karpenter.sh"), idx("apply -f")
	if nodeClass < 0 || nodePool < 0 || apply < 0 {
		t.Fatalf("missing a call (ec2nodeclasses wait=%d, nodepools wait=%d, apply=%d): %v", nodeClass, nodePool, apply, calls)
	}
	if nodeClass > apply || nodePool > apply {
		t.Fatalf("the node class was applied before its CRDs were confirmed: %v", calls)
	}
}

// TestKarpenterCRDTimeoutFailsWithTheApplicationsOwnState is the failure branch: CRDs that never
// appear must return an error — the caller's REQUIRED failure — that carries what the karpenter
// Application reports, and must not apply anything. Before #9678 this branch was four retries and a
// buried warning on a SUCCESS deploy.
func TestKarpenterCRDTimeoutFailsWithTheApplicationsOwnState(t *testing.T) {
	notFound := `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "ec2nodeclasses.karpenter.k8s.aws" not found`
	log := karpenterKubectl(t, notFound, 1, "sync=Unknown health=Missing conditions=failed to resolve revision")
	origWait, origPoll := karpenterCRDMaxWait, karpenterCRDPollInterval
	karpenterCRDMaxWait, karpenterCRDPollInterval = 50*time.Millisecond, time.Hour
	t.Cleanup(func() { karpenterCRDMaxWait, karpenterCRDPollInterval = origWait, origPoll })

	err := applyKarpenterNodeClass(context.Background(), provKarpenterOutputs(),
		&argocd.InfraFacts{Provider: "aws", EnableKarpenter: true}, io.Discard, io.Discard)
	if !errors.Is(err, argocd.ErrCRDNotEstablished) {
		t.Fatalf("applyKarpenterNodeClass() = %v, want ErrCRDNotEstablished", err)
	}
	for _, want := range []string{"ec2nodeclasses.karpenter.k8s.aws", "failed to resolve revision"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the error does not carry %q: %v", want, err)
		}
	}
	for _, c := range readCalls(t, log) {
		if strings.Contains(c, "apply") {
			t.Fatalf("the node class was applied although its CRDs never established: %v", readCalls(t, log))
		}
	}
}

// TestKarpenterApplyRetriesOnlyDiscoveryLag: once the CRDs are Established, the apply retries only a
// discovery cache that has not caught up (`resource mapping not found`), and a real apply failure is
// returned at once.
func TestKarpenterApplyRetriesOnlyDiscoveryLag(t *testing.T) {
	origInterval := karpenterApplyRetryInterval
	karpenterApplyRetryInterval = time.Millisecond
	t.Cleanup(func() { karpenterApplyRetryInterval = origInterval })
	orig := deleteKarpenterNodePool
	t.Cleanup(func() { deleteKarpenterNodePool = orig })
	deleteKarpenterNodePool = func(string, io.Writer, io.Writer) error { return nil }

	stub := func(t *testing.T, firstApply string) string {
		dir := t.TempDir()
		counter := filepath.Join(dir, "n")
		log := filepath.Join(dir, "calls.log")
		provStubTool(t, "kubectl", "#!/bin/sh\nprintf '%s\\n' \"$*\" >> "+log+"\n"+
			"case \"$1\" in\n"+
			"  apply) n=$(cat "+counter+" 2>/dev/null || echo 0); n=$((n+1)); printf '%s' \"$n\" > "+counter+"\n"+
			"    if [ \"$n\" = 1 ]; then printf '%s' '"+firstApply+"' >&2; exit 1; fi; exit 0;;\n"+
			"esac\nexit 0\n")
		return log
	}

	t.Run("discovery lag is retried", func(t *testing.T) {
		log := stub(t, `resource mapping not found for name: "default": no matches for kind "NodePool"`)
		if err := applyKarpenterNodeClass(context.Background(), provKarpenterOutputs(),
			&argocd.InfraFacts{Provider: "aws", EnableKarpenter: true}, io.Discard, io.Discard); err != nil {
			t.Fatalf("applyKarpenterNodeClass() = %v, want nil after one retry", err)
		}
		applies := 0
		for _, c := range readCalls(t, log) {
			if strings.HasPrefix(c, "apply") {
				applies++
			}
		}
		if applies != 2 {
			t.Errorf("apply was issued %d times, want 2 (lag, then success)", applies)
		}
	})

	t.Run("a real failure is not retried", func(t *testing.T) {
		log := stub(t, `Error from server (Forbidden): ec2nodeclasses.karpenter.k8s.aws is forbidden`)
		err := applyKarpenterNodeClass(context.Background(), provKarpenterOutputs(),
			&argocd.InfraFacts{Provider: "aws", EnableKarpenter: true}, io.Discard, io.Discard)
		if err == nil || !strings.Contains(err.Error(), "kubectl apply of the Karpenter EC2NodeClass/NodePool failed") {
			t.Fatalf("applyKarpenterNodeClass() = %v, want the apply failure", err)
		}
		applies := 0
		for _, c := range readCalls(t, log) {
			if strings.HasPrefix(c, "apply") {
				applies++
			}
		}
		if applies != 1 {
			t.Errorf("a non-race failure was retried: %d applies", applies)
		}
	})
}
