// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// scriptedKubectl answers each call by the first matching prefix in replies; unmatched calls succeed
// with "". It records every call.
type scriptedKubectl struct {
	replies []scriptedReply
	calls   []string
}

// scriptedReply is one canned answer.
type scriptedReply struct {
	prefix string
	out    string
	err    error
}

// run implements Kubectl.
func (s *scriptedKubectl) run(_ context.Context, args ...string) (string, error) {
	call := strings.Join(args, " ")
	s.calls = append(s.calls, call)
	for _, r := range s.replies {
		if strings.HasPrefix(call, r.prefix) {
			return r.out, r.err
		}
	}
	return "", nil
}

// pinnedObject is a live object JSON carrying our pin and owned by app.
func pinnedObject(app string) string {
	return fmt.Sprintf(`{"metadata":{"labels":{%q:"true"},"annotations":{%q:%q,%q:%q}}}`,
		MigrationPinLabel, trackingIDAnnotation, app+":apps/Deployment:default/web", syncOptionsAnnotation, pinValue)
}

// The real seam runs kubectl without a shell and names the command in its error.
func TestKubectlRun_ExecFailureIsNamed(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	_, err := kubectlRun(context.Background(), "get", "pods", "-n", "x")
	if err == nil || !strings.Contains(err.Error(), "kubectl get pods -n") {
		t.Fatalf("want a named kubectl failure, got %v", err)
	}
}

func TestIsHookDocumentAndNotFound(t *testing.T) {
	if !IsHookDocument(map[string]string{hookAnnotation: "PreSync"}) || IsHookDocument(nil) {
		t.Error("IsHookDocument misclassifies")
	}
	for _, e := range []error{errNotFound, errors.New(`the server doesn't have a resource type "externalsecret"`), errors.New("Error from server (NotFound)")} {
		if !isNotFound(e) {
			t.Errorf("%v must read as not found", e)
		}
	}
	if isNotFound(nil) || isNotFound(errors.New("forbidden")) {
		t.Error("nil and forbidden are not not-found")
	}
}

// Each failure before the push aborts without pushing; after it, failures degrade to logs.
func TestRunAppsMigration_FailureModes(t *testing.T) {
	refs := []ResourceRef{{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "web", TargetApp: "svc-web"}}
	opts := MigrationOptions{Timeout: time.Millisecond, Poll: time.Millisecond, Sleep: instant}

	t.Run("hold fails", func(t *testing.T) {
		k := &scriptedKubectl{replies: []scriptedReply{{prefix: "patch", err: errors.New("forbidden")}}}
		t.Cleanup(SetKubectlForTest(k.run))
		if _, err := RunAppsMigration(context.Background(), refs, func() error { t.Fatal("pushed"); return nil }, opts, &bytes.Buffer{}); err == nil {
			t.Fatal("want the hold failure")
		}
	})
	t.Run("pin label fails", func(t *testing.T) {
		k := &scriptedKubectl{replies: []scriptedReply{{prefix: "label --overwrite", err: errors.New("forbidden")}}}
		t.Cleanup(SetKubectlForTest(k.run))
		if _, err := RunAppsMigration(context.Background(), refs, func() error { t.Fatal("pushed"); return nil }, opts, &bytes.Buffer{}); err == nil {
			t.Fatal("want the pin failure")
		}
	})
	t.Run("object absent is skipped", func(t *testing.T) {
		k := &scriptedKubectl{replies: []scriptedReply{{prefix: "annotate --overwrite deployment.apps", err: errors.New("NotFound")}}}
		t.Cleanup(SetKubectlForTest(k.run))
		res, err := RunAppsMigration(context.Background(), refs, func() error { return nil }, opts, &bytes.Buffer{})
		if err != nil || !res.Pushed || len(res.Pending) != 0 {
			t.Fatalf("an absent object needs no protection: %+v %v", res, err)
		}
	})
	t.Run("push fails", func(t *testing.T) {
		k := &scriptedKubectl{}
		t.Cleanup(SetKubectlForTest(k.run))
		_, err := RunAppsMigration(context.Background(), refs, func() error { return errors.New("rejected") }, opts, &bytes.Buffer{})
		if err == nil || !strings.Contains(err.Error(), "push the move") {
			t.Fatalf("want the push failure, got %v", err)
		}
	})
	t.Run("unpin and release fail after push", func(t *testing.T) {
		k := &scriptedKubectl{replies: []scriptedReply{
			{prefix: "get deployment.apps web", out: pinnedObject("svc-web")},
			{prefix: "annotate deployment.apps web -n default " + syncOptionsAnnotation + "-", err: errors.New("conflict")},
		}}
		t.Cleanup(SetKubectlForTest(k.run))
		var out bytes.Buffer
		res, err := RunAppsMigration(context.Background(), refs, func() error { return nil }, opts, &out)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Pending) != 1 || !strings.Contains(out.String(), "stays protected") {
			t.Fatalf("a failed unpin keeps the object pending: %+v %q", res, out.String())
		}
	})
	t.Run("release fails", func(t *testing.T) {
		k := &scriptedKubectl{replies: []scriptedReply{
			{prefix: "get deployment.apps web", out: pinnedObject("svc-web")},
			{prefix: `patch applications.argoproj.io apps -n argocd --type merge -p {"spec":{"syncPolicy":{"automated":{"prune":true}}}}`, err: errors.New("conflict")},
		}}
		t.Cleanup(SetKubectlForTest(k.run))
		var out bytes.Buffer
		if _, err := RunAppsMigration(context.Background(), refs, func() error { return nil }, opts, &out); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), "next deploy restores it") {
			t.Errorf("a failed release must be logged, got %q", out.String())
		}
	})
	t.Run("invalid ref refused", func(t *testing.T) {
		if _, err := RunAppsMigration(context.Background(), []ResourceRef{{Kind: "Deployment", Namespace: "default", Name: "-x"}}, func() error { return nil }, opts, &bytes.Buffer{}); err == nil {
			t.Fatal("want the invalid ref refused")
		}
	})
	t.Run("default options and cancelled wait", func(t *testing.T) {
		k := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: pinnedObject("apps")}}}
		t.Cleanup(SetKubectlForTest(k.run))
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		res, err := RunAppsMigration(ctx, refs, func() error { return nil }, MigrationOptions{}, &bytes.Buffer{})
		if err != nil || len(res.Pending) != 1 {
			t.Fatalf("a cancelled wait leaves the object pending: %+v %v", res, err)
		}
	})
}

// unpin never strips a sync-options value a person set, and does nothing to an object we did not pin.
func TestUnpin_OnlyRemovesOurPin(t *testing.T) {
	r := ResourceRef{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "web"}
	k := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: `{"metadata":{"labels":{"` + MigrationPinLabel + `":"true"},"annotations":{"` + syncOptionsAnnotation + `":"ServerSideApply=true"}}}`}}}
	t.Cleanup(SetKubectlForTest(k.run))
	if err := unpin(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	for _, c := range k.calls {
		if strings.Contains(c, syncOptionsAnnotation+"-") {
			t.Errorf("a person's sync option was removed: %q", c)
		}
	}
	k2 := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: `{"metadata":{}}`}}}
	t.Cleanup(SetKubectlForTest(k2.run))
	if err := unpin(context.Background(), r); err != nil || len(k2.calls) != 1 {
		t.Errorf("an unpinned object must be left alone: %v %v", err, k2.calls)
	}
	k3 := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: `not json`}}}
	t.Cleanup(SetKubectlForTest(k3.run))
	if err := unpin(context.Background(), r); err == nil {
		t.Error("an unparseable object must be an error")
	}
}

func TestSweepAdoptedPins_Branches(t *testing.T) {
	ok := ResourceRef{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "web", TargetApp: "svc-web"}
	gone := ResourceRef{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "gone", TargetApp: "svc-gone"}
	broken := ResourceRef{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "broken", TargetApp: "svc-broken"}
	waiting := ResourceRef{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "waiting", TargetApp: "svc-waiting"}
	stuck := ResourceRef{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "stuck", TargetApp: "svc-stuck"}
	invalid := ResourceRef{Kind: "Deployment", Namespace: "default", Name: "-x", TargetApp: "svc-x"}
	k := &scriptedKubectl{replies: []scriptedReply{
		{prefix: "get deployment.apps web ", out: pinnedObject("svc-web")},
		{prefix: "get deployment.apps gone ", err: errors.New("NotFound")},
		{prefix: "get deployment.apps broken ", err: errors.New("timeout")},
		{prefix: "get deployment.apps waiting ", out: pinnedObject("apps")},
		{prefix: "get deployment.apps stuck ", out: pinnedObject("svc-stuck")},
		{prefix: "label deployment.apps stuck", err: errors.New("conflict")},
	}}
	t.Cleanup(SetKubectlForTest(k.run))
	var out bytes.Buffer
	still := SweepAdoptedPins(context.Background(), []ResourceRef{ok, gone, broken, waiting, stuck, invalid}, &out)
	names := []string{}
	for _, r := range still {
		names = append(names, r.Name)
	}
	if strings.Join(names, ",") != "broken,waiting,stuck" {
		t.Errorf("still pending = %v", names)
	}
	for _, c := range k.calls {
		if strings.Contains(c, `"prune":true`) {
			t.Error("pruning must stay held while anything is pending")
		}
	}

	k2 := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: pinnedObject("svc-web")}, {prefix: "patch", err: errors.New("nope")}}}
	t.Cleanup(SetKubectlForTest(k2.run))
	out.Reset()
	if still := SweepAdoptedPins(context.Background(), []ResourceRef{ok}, &out); len(still) != 0 || !strings.Contains(out.String(), "Could not turn pruning back on") {
		t.Errorf("release failure must be logged: %v %q", still, out.String())
	}
}

func TestRequestOwnedAppsRefreshAndStatusRead(t *testing.T) {
	k := &scriptedKubectl{replies: []scriptedReply{{prefix: "annotate", err: errors.New("no cluster")}}}
	t.Cleanup(SetKubectlForTest(k.run))
	var out bytes.Buffer
	RequestOwnedAppsRefresh(context.Background(), &out)
	if strings.Count(out.String(), "Could not ask") != 2 {
		t.Errorf("both refresh failures must be logged, got %q", out.String())
	}

	var errb bytes.Buffer
	k2 := &scriptedKubectl{replies: []scriptedReply{{prefix: "get applications.argoproj.io -n argocd -l " + AppsUnitLabel, err: errors.New("no cluster")}}}
	t.Cleanup(SetKubectlForTest(k2.run))
	if _, _, ok := ReadOwnedAppsStatus(&errb); ok || !strings.Contains(errb.String(), "could not read") {
		t.Errorf("a failed read is not ok: %q", errb.String())
	}
	k3 := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: "not json"}}}
	t.Cleanup(SetKubectlForTest(k3.run))
	errb.Reset()
	if _, _, ok := ReadOwnedAppsStatus(&errb); ok || !strings.Contains(errb.String(), "could not parse") {
		t.Errorf("an unparseable read is not ok: %q", errb.String())
	}
	k4 := &scriptedKubectl{replies: []scriptedReply{{prefix: "get", out: `{"items":[{"status":{"health":{"status":"Progressing"},"sync":{"status":"Synced"},"resources":[{"kind":"Deployment","name":"web","status":"Synced","health":{"status":"Progressing"}}]}}]}`}}}
	t.Cleanup(SetKubectlForTest(k4.run))
	agg, svc, ok := ReadOwnedAppsStatus(&errb)
	if !ok || agg.Health != "Progressing" || svc["web"].Health != "Progressing" {
		t.Errorf("status = %+v %+v %v", agg, svc, ok)
	}
	if _, _, err := parseOwnedAppsList([]byte(`{"items":["x"]}`)); err == nil {
		t.Error("an item that is not an Application must be an error")
	}
}
