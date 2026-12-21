// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

// ErrCRDNotEstablished is the deadline outcome of AwaitCRDsEstablished: the CRD was still absent, or
// present and not Established, when the caller's deadline passed. The operator that installs it is
// slow, stuck, or was never installed — which of the three is a question for the operator's own
// status (DescribeApplication), not for another wait.
var ErrCRDNotEstablished = errors.New("CRD not Established before the deadline")

// ErrCRDWaitUnanswerable is the outcome of AwaitCRDsEstablished when the question could not be asked
// at all: the API server is unreachable, RBAC refused the read, kubectl is missing. Waiting longer
// does not change any of those, so the wait returns at once rather than burning its deadline.
var ErrCRDWaitUnanswerable = errors.New("could not ask whether the CRD is Established")

// AwaitCRDsEstablished blocks until every CRD in crds reports condition=Established, in order, on
// ONE shared deadline, polling every poll while a CRD is still being installed.
//
// It is the ordering primitive between "an operator's Application was applied" and "a custom
// resource of that operator's kind is applied": an ArgoCD-installed operator registers its CRDs
// asynchronously, so a CR applied straight after the Application is a race the apply loses with
// `no matches for kind` / `resource mapping not found`. Waiting on the CRD's own Established
// condition is the Kubernetes contract for "the API server now serves this kind" — it is what
// `kubectl wait --for=condition=established` is for, and what Helm and the operator SDKs wait on.
//
// A poll, not one `kubectl wait`: on a named resource that does not exist yet `kubectl wait` fails
// IMMEDIATELY with `(NotFound)` rather than blocking, and on a fresh cluster the CRD does not exist
// yet — exactly the case this has to cover. Each kubectl call is bounded by what is left of the
// deadline, so a CRD that exists but never establishes cannot overrun it by kubectl's own timeout.
//
// kubectl's own output is CAPTURED, never streamed: on a fresh cluster the first polls are
// `Error from server (NotFound)`, which is the expected state of a CRD still being installed and
// read, in a job log, as a failure (#9678). Each poll prints one line saying what it is waiting for;
// the captured text reaches the log only inside a returned error, when it is the reason.
//
// Outcomes:
//   - nil — every CRD is Established.
//   - ErrCRDNotEstablished (wrapped, naming the CRD and its last state) — the deadline passed.
//   - ErrCRDWaitUnanswerable (wrapped, with kubectl's reason) — the question could not be asked.
//   - ctx.Err() (wrapped) — the job was cancelled; returned before any further kubectl call.
func AwaitCRDsEstablished(ctx context.Context, crds []string, deadline time.Time, poll time.Duration, stdout io.Writer) error {
	for _, crd := range crds {
		if err := awaitOneCRD(ctx, crd, deadline, poll, stdout); err != nil {
			return err
		}
	}
	return nil
}

// awaitOneCRD is AwaitCRDsEstablished for one CRD.
func awaitOneCRD(ctx context.Context, crd string, deadline time.Time, poll time.Duration, stdout io.Writer) error {
	for attempt := 1; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("waiting for the %s CRD: %w", crd, err)
		}
		var captured bytes.Buffer
		err := waitForCRDEstablishedWithin(crd, crdPollTimeout(deadline), &captured, &captured)
		if err == nil {
			fmt.Fprintf(stdout, "  ✓ %s is Established.\n", crd)
			return nil
		}
		out := captured.String()
		if !isCRDPendingEstablishment(out) {
			return fmt.Errorf("%w %s: %s", ErrCRDWaitUnanswerable, crd, lastLine(out, err))
		}
		state := "not Established yet"
		if strings.Contains(out, "(NotFound)") || strings.Contains(out, "no matching resources found") {
			state = "not created yet"
		}
		if !time.Now().Add(poll).Before(deadline) {
			return fmt.Errorf("%w: %s was still %s after %d attempt(s)", ErrCRDNotEstablished, crd, state, attempt)
		}
		fmt.Fprintf(stdout, "  %s isn't Established yet (attempt %d) — %s; waiting %s for its operator to install it...\n",
			crd, attempt, state, poll)
		select {
		case <-ctx.Done():
			return fmt.Errorf("waiting for the %s CRD: %w", crd, ctx.Err())
		case <-time.After(poll):
		}
	}
}

// crdPollTimeout is how long one `kubectl wait` may block: crdEstablishTimeout, or what is left of
// the deadline if that is less, and never under one second (kubectl rejects --timeout=0s as "wait
// forever" is not what it means).
func crdPollTimeout(deadline time.Time) time.Duration {
	left := time.Until(deadline)
	if left > crdEstablishTimeout {
		left = crdEstablishTimeout
	}
	if left < time.Second {
		left = time.Second
	}
	return left
}

// lastLine is the last non-blank line of kubectl's captured output — the line that carries its
// reason — or the exec error when kubectl printed nothing.
func lastLine(out string, err error) string {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			return l
		}
	}
	return err.Error()
}

// DescribeApplication is one line saying where an ArgoCD Application stands: its sync and health
// status and, when it has them, its operation message and condition messages. It is what a CRD
// timeout needs next to it, because the timeout alone cannot tell "the operator is slow" from "the
// operator's Application can never sync" — and only the second is a defect in what we rendered.
// Best-effort: a read that fails says so instead of guessing.
func DescribeApplication(name string) string {
	if !k8sNameRe.MatchString(name) {
		return fmt.Sprintf("refusing to describe %q: not a valid Application name", name)
	}
	var out, errOut bytes.Buffer
	cmd := fmt.Sprintf("kubectl get application %s -n argocd -o "+
		`jsonpath='sync={.status.sync.status} health={.status.health.status} operation={.status.operationState.phase}: {.status.operationState.message} conditions={.status.conditions[*].message}'`,
		name)
	if err := utils.ExecuteCommand(cmd, ".", nil, &out, &errOut); err != nil {
		// Both streams: kubectl writes its reason to stderr, but classifying on one stream is how a
		// diagnostic ends up reading a failure it never saw.
		return fmt.Sprintf("the %s Application could not be read (%s)", name, lastLine(out.String()+"\n"+errOut.String(), err))
	}
	return strings.TrimSpace(out.String())
}

// deleteIfKindServed runs a `kubectl delete <kind> …` reaper and treats "the API server does not
// serve this kind" as the success it is: a kind with no CRD has no objects, so there is nothing stale
// to remove. Before this, a cluster that never installed cert-manager logged
// `could not remove stale cert-manager ClusterIssuer` on every deploy (#9678) — a warning about an
// object that cannot exist. Every other failure is returned for the caller to report.
func deleteIfKindServed(cmd string, stdout, stderr io.Writer) error {
	// kubectl writes the refusal to stderr; both streams are read so the classification does not
	// depend on which one a given kubectl (or a test's stub) used.
	var out, errOut bytes.Buffer
	err := utils.ExecuteCommand(cmd, ".", nil, io.MultiWriter(stdout, &out), &errOut)
	if err == nil {
		_, _ = io.Copy(stderr, &errOut)
		return nil
	}
	if strings.Contains(out.String()+errOut.String(), "the server doesn't have a resource type") {
		return nil
	}
	_, _ = io.Copy(stderr, &errOut)
	return fmt.Errorf("%w: %s", err, lastLine(out.String()+"\n"+errOut.String(), err))
}

// IsOperatorNotReady is isOperatorNotReady for callers outside this package that apply a custom
// resource of an ArgoCD-installed operator and must tell "the kind is not served yet" from a real
// apply failure (the Karpenter node class).
func IsOperatorNotReady(kubectlOutput string) bool { return isOperatorNotReady(kubectlOutput) }
