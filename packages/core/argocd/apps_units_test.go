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

	"gopkg.in/yaml.v3"
)

// migrationRefsFixture is two service objects and one orphan.
func migrationRefsFixture() []ResourceRef {
	return []ResourceRef{
		{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "web", TargetApp: "svc-web"},
		{Kind: "Service", Namespace: "default", Name: "web", TargetApp: "svc-web"},
		{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "gone"},
	}
}

// The order IS the safety argument (apps_units.go): pruning is held and every object pinned before
// git changes, adoption is awaited before any pin comes off, and pruning is released last. An
// orphan is pinned and never unpinned.
func TestPlanAppsMigration_StepOrder(t *testing.T) {
	steps, err := PlanAppsMigration(migrationRefsFixture())
	if err != nil {
		t.Fatal(err)
	}
	pos := map[MigrationStepKind][]int{}
	for i, s := range steps {
		pos[s.Kind] = append(pos[s.Kind], i)
	}
	first := func(k MigrationStepKind) int { return pos[k][0] }
	last := func(k MigrationStepKind) int { return pos[k][len(pos[k])-1] }

	if first(StepHoldAppsPrune) != 0 {
		t.Errorf("hold must be the first step, got %v", steps[0].Kind)
	}
	if len(pos[StepPin]) != 3 || len(pos[StepUnpin]) != 2 {
		t.Fatalf("want 3 pins and 2 unpins (the orphan stays pinned), got %d / %d", len(pos[StepPin]), len(pos[StepUnpin]))
	}
	if len(pos[StepPush]) != 1 {
		t.Fatalf("the repository change must be pushed exactly once, got %d", len(pos[StepPush]))
	}
	inOrder := last(StepPin) < first(StepPush) && first(StepPush) < first(StepRefresh) &&
		first(StepRefresh) < first(StepAwaitAdoption) && first(StepAwaitAdoption) < first(StepUnpin) &&
		last(StepUnpin) < first(StepReleaseAppsPrune)
	if !inOrder {
		t.Errorf("steps out of order: %v", kinds(steps))
	}
	if last(StepReleaseAppsPrune) != len(steps)-1 {
		t.Errorf("release must be the last step: %v", kinds(steps))
	}
	for _, i := range pos[StepUnpin] {
		if steps[i].Resource.TargetApp == "" {
			t.Errorf("an orphan must never be unpinned: %v", steps[i].Resource)
		}
	}
}

// kinds lists the step kinds for a failure message.
func kinds(steps []MigrationStep) []MigrationStepKind {
	out := make([]MigrationStepKind, len(steps))
	for i, s := range steps {
		out[i] = s.Kind
	}
	return out
}

// A ref parsed from a customer-editable file is refused before it can reach a kubectl argument.
func TestPlanAppsMigration_RefusesHostileRefs(t *testing.T) {
	for _, r := range []ResourceRef{
		{Kind: "Deployment", Namespace: "default", Name: "--kubeconfig=/tmp/x"},
		{Kind: "Deployment", Namespace: "default", Name: "web; rm -rf /"},
		{Kind: "Deploy ment", Namespace: "default", Name: "web"},
		{Kind: "Deployment", Namespace: "-n", Name: "web"},
		{Kind: "Deployment", Group: "apps/../x", Namespace: "default", Name: "web"},
		{Kind: "Deployment", Namespace: "default", Name: "web", TargetApp: "-l x"},
	} {
		if _, err := PlanAppsMigration([]ResourceRef{r}); err == nil {
			t.Errorf("ref %+v must be refused", r)
		}
	}
}

// fakeCluster is a kubectl stand-in: it records every call and answers reads from owners.
type fakeCluster struct {
	calls  []string
	owners map[string]string // "<type>/<name>" → app named by the tracking id
	failOn string            // a call prefix that fails
	pushed bool
	order  []string
}

// run implements Kubectl.
func (f *fakeCluster) run(_ context.Context, args ...string) (string, error) {
	call := strings.Join(args, " ")
	f.calls = append(f.calls, call)
	stage := "before-push"
	if f.pushed {
		stage = "after-push"
	}
	f.order = append(f.order, stage+": "+call)
	if f.failOn != "" && strings.HasPrefix(call, f.failOn) {
		return "", errors.New("boom")
	}
	if args[0] == "get" && len(args) > 2 {
		key := args[1] + "/" + args[2]
		app, ok := f.owners[key]
		if !ok {
			return "", errors.New(`Error from server (NotFound): not found`)
		}
		return fmt.Sprintf(`{"metadata":{"name":%q,"labels":{%q:"true"},"annotations":{%q:%q,%q:"Prune=false"}}}`,
			args[2], MigrationPinLabel, trackingIDAnnotation, app+":apps/Deployment:default/"+args[2], syncOptionsAnnotation), nil
	}
	return "", nil
}

// instant makes the adoption wait return at once.
func instant(context.Context, time.Duration) error { return nil }

func TestRunAppsMigration_AdoptedObjectsAreUnpinnedAndPruneReleased(t *testing.T) {
	f := &fakeCluster{owners: map[string]string{
		"deployment.apps/web":  "svc-web",
		"service/web":          "svc-web",
		"deployment.apps/gone": "apps",
	}}
	t.Cleanup(SetKubectlForTest(f.run))
	var out bytes.Buffer
	res, err := RunAppsMigration(context.Background(), migrationRefsFixture(), func() error { f.pushed = true; return nil },
		MigrationOptions{Timeout: time.Second, Poll: time.Millisecond, Sleep: instant}, &out)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Pushed || len(res.Pending) != 0 || len(res.Orphans) != 1 {
		t.Fatalf("result = %+v", res)
	}
	// Every pin lands before the push; the hold is the very first call; the release the last.
	if !strings.Contains(f.order[0], `before-push: patch applications.argoproj.io apps -n argocd --type merge -p {"spec":{"syncPolicy":{"automated":{"prune":false}}}}`) {
		t.Errorf("first call must hold pruning, got %q", f.order[0])
	}
	pins := 0
	for _, c := range f.order {
		if strings.Contains(c, "annotate --overwrite") && strings.Contains(c, "Prune=false") {
			pins++
			if !strings.HasPrefix(c, "before-push") {
				t.Errorf("a pin landed after the push: %q", c)
			}
		}
		if strings.Contains(c, "sync-options-") && !strings.HasPrefix(c, "after-push") {
			t.Errorf("a pin came off before the push: %q", c)
		}
		if strings.Contains(c, "sync-options-") && strings.Contains(c, " gone ") {
			t.Errorf("the orphan was unpinned: %q", c)
		}
	}
	if pins != 3 {
		t.Errorf("want 3 pins, got %d:\n%s", pins, strings.Join(f.order, "\n"))
	}
	lastCall := f.order[len(f.order)-1]
	if !strings.Contains(lastCall, `"prune":true`) {
		t.Errorf("last call must release pruning, got %q", lastCall)
	}
}

// A failed pin stops the move BEFORE git changes, and undoes what it did.
func TestRunAppsMigration_PinFailureNeverPushes(t *testing.T) {
	f := &fakeCluster{owners: map[string]string{"deployment.apps/web": "apps"}, failOn: "label --overwrite service"}
	t.Cleanup(SetKubectlForTest(f.run))
	pushed := false
	_, err := RunAppsMigration(context.Background(), migrationRefsFixture(), func() error { pushed = true; return nil },
		MigrationOptions{Sleep: instant}, &bytes.Buffer{})
	if err == nil {
		t.Fatal("want the pin failure returned")
	}
	if pushed {
		t.Fatal("the repository must not change when an object could not be protected")
	}
	if !strings.Contains(f.calls[len(f.calls)-1], `"prune":true`) {
		t.Errorf("the hold must be undone on abort, last call %q", f.calls[len(f.calls)-1])
	}
}

// An object its new Application has not adopted when the wait ends stays pinned, pruning stays
// held, and the object is reported pending for the next deploy.
func TestRunAppsMigration_UnadoptedStaysProtected(t *testing.T) {
	f := &fakeCluster{owners: map[string]string{"deployment.apps/web": "apps", "service/web": "svc-web"}}
	t.Cleanup(SetKubectlForTest(f.run))
	var out bytes.Buffer
	res, err := RunAppsMigration(context.Background(), migrationRefsFixture()[:2], func() error { f.pushed = true; return nil },
		MigrationOptions{Timeout: time.Millisecond, Poll: time.Millisecond, Sleep: instant}, &out)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Pending) != 1 || res.Pending[0].Kind != "Deployment" {
		t.Fatalf("want the Deployment pending, got %+v", res.Pending)
	}
	for _, c := range f.calls {
		if strings.Contains(c, `"prune":true`) {
			t.Errorf("pruning must stay held while an object is unadopted: %q", c)
		}
		if strings.Contains(c, "deployment.apps web") && strings.Contains(c, "sync-options-") {
			t.Errorf("the unadopted Deployment was unpinned: %q", c)
		}
	}
	if !strings.Contains(out.String(), "not yet adopted") {
		t.Errorf("the hold must be logged, got %q", out.String())
	}

	// The next deploy's sweep finishes it once adopted.
	f.owners["deployment.apps/web"] = "svc-web"
	f.calls = nil
	if still := SweepAdoptedPins(context.Background(), res.Pending, &out); len(still) != 0 {
		t.Fatalf("sweep left %v pending", still)
	}
	if !strings.Contains(strings.Join(f.calls, "\n"), `"prune":true`) {
		t.Errorf("the sweep must release pruning once nothing is pending:\n%s", strings.Join(f.calls, "\n"))
	}
}

func TestOwningApp(t *testing.T) {
	cases := []struct {
		ann, lab map[string]string
		want     string
	}{
		{map[string]string{trackingIDAnnotation: "svc-web:apps/Deployment:default/web"}, nil, "svc-web"},
		{map[string]string{trackingIDAnnotation: "argocd_svc-web:apps/Deployment:default/web"}, nil, "svc-web"},
		{nil, map[string]string{instanceLabel: "apps"}, "apps"},
		{nil, nil, ""},
	}
	for _, c := range cases {
		if got := OwningApp(c.ann, c.lab); got != c.want {
			t.Errorf("OwningApp(%v, %v) = %q, want %q", c.ann, c.lab, got, c.want)
		}
	}
}

// The per-service Applications fold into one status that is never better than its worst member.
func TestParseOwnedAppsList(t *testing.T) {
	raw := `{"items":[
	 {"status":{"health":{"status":"Healthy"},"sync":{"status":"Synced","revision":"abc"},
	   "resources":[{"kind":"Deployment","name":"web","status":"Synced","health":{"status":"Healthy"}}]}},
	 {"status":{"health":{"status":"Degraded"},"sync":{"status":"OutOfSync"},
	   "resources":[{"kind":"Deployment","name":"api","status":"OutOfSync","health":{"status":"Degraded","message":"crash"}}]}}]}`
	agg, svc, err := parseOwnedAppsList([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if agg.Health != "Degraded" || agg.Sync != "OutOfSync" {
		t.Errorf("aggregate = %+v", agg)
	}
	if svc["web"].Health != "Healthy" || svc["api"].Message != "crash" {
		t.Errorf("services = %+v", svc)
	}
	if got := MergeAppHealth(AddOnHealth{Health: "Healthy", Sync: "Synced"}, AddOnHealth{Health: "weird", Sync: "Synced"}); got.Health != "weird" {
		t.Errorf("an unknown state must rank as Unknown (worse than Healthy), got %+v", got)
	}
}

// user-apps.yaml renders the per-service ApplicationSet at exactly the paths the provisioner writes
// (argocd.OwnedRepoPath), keeps workloads on Application deletion, and leaves Argo CD's own
// placeholders for Argo CD.
func TestRender_ServicesApplicationSetMatchesTheOwnedTree(t *testing.T) {
	for _, appsPath := range []string{"", "deploy/apps"} {
		t.Run("apps_path="+appsPath, func(t *testing.T) {
			vc := cfg("aws")
			vc.Repositories.AppsDestinationRepo = "https://github.com/acme/demo"
			vc.Repositories.AppsPath = appsPath
			files := renderAll(t, BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn}, vc))
			dec := yaml.NewDecoder(strings.NewReader(files["user-apps.yaml"]))
			var set map[string]interface{}
			for {
				var doc map[string]interface{}
				if err := dec.Decode(&doc); err != nil {
					break
				}
				if doc["kind"] == "ApplicationSet" {
					set = doc
				}
			}
			if set == nil {
				t.Fatalf("no ApplicationSet in user-apps.yaml:\n%s", files["user-apps.yaml"])
			}
			meta := set["metadata"].(map[string]interface{})
			if meta["name"] != ServicesAppSetName {
				t.Errorf("name = %v", meta["name"])
			}
			spec := set["spec"].(map[string]interface{})
			if spec["syncPolicy"].(map[string]interface{})["preserveResourcesOnDeletion"] != true {
				t.Error("preserveResourcesOnDeletion must be true: deleting a service's Application must not delete its workloads")
			}
			var paths []string
			for _, g := range spec["generators"].([]interface{}) {
				git := g.(map[string]interface{})["git"].(map[string]interface{})
				for _, d := range git["directories"].([]interface{}) {
					paths = append(paths, d.(map[string]interface{})["path"].(string))
				}
			}
			want := []string{OwnedRepoPath(appsPath, OwnedServicesDir) + "/*", OwnedRepoPath(appsPath, OwnedSharedDir)}
			if strings.Join(paths, ",") != strings.Join(want, ",") {
				t.Errorf("generator paths = %v, want %v", paths, want)
			}
			tmpl := spec["template"].(map[string]interface{})
			tm := tmpl["metadata"].(map[string]interface{})
			name := tm["name"].(string)
			if !strings.Contains(name, ServiceAppPrefix+"{{ .path.basename }}") || !strings.Contains(name, SharedAppName) {
				t.Errorf("template name must be resolved by Argo CD, got %q", name)
			}
			if tm["labels"].(map[string]interface{})[AppsUnitLabel] != "{{ .values.unit }}" {
				t.Errorf("template must label each Application with %s: %v", AppsUnitLabel, tm["labels"])
			}
			ts := tmpl["spec"].(map[string]interface{})
			if ts["project"] != "apps" {
				t.Errorf("project = %v", ts["project"])
			}
			auto := ts["syncPolicy"].(map[string]interface{})["automated"].(map[string]interface{})
			if auto["prune"] != true || auto["selfHeal"] != true {
				t.Errorf("each service Application must prune and self-heal on its own: %v", auto)
			}
		})
	}
}
