// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// A long service name still yields an Application name inside one DNS label, and two long names
// sharing a prefix stay distinct.
func TestUnitDirName(t *testing.T) {
	if unitDirName("web") != "web" {
		t.Error("a short name is used as is")
	}
	a := unitDirName(strings.Repeat("a", 63))
	b := unitDirName(strings.Repeat("a", 62) + "b")
	if len(argocd.ServiceAppName(a)) > 63 || a == b || strings.HasSuffix(a, "--") {
		t.Errorf("long names: %q %q", a, b)
	}
}

func TestReadOwnership_Errors(t *testing.T) {
	for name, body := range map[string]string{
		"not json":     "{",
		"wrong schema": `{"schema":"other","files":{}}`,
	} {
		if _, ok, err := readOwnershipBytes([]byte(body)); err == nil || !ok {
			t.Errorf("%s: want an error, got ok=%v err=%v", name, ok, err)
		}
	}
	rec, ok, err := readOwnershipBytes([]byte(fmt.Sprintf(`{"schema":%q}`, ownershipSchema)))
	if err != nil || !ok || rec.Files == nil {
		t.Errorf("a record with no files reads as empty: %+v %v %v", rec, ok, err)
	}
	// Unreadable (a directory where the file should be).
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(argocd.OwnershipFile)), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readOwnership(dir); err == nil {
		t.Error("an unreadable ownership file must be an error")
	}
	if err := writeOwnership(dir, ownershipRecord{Files: map[string]string{}}); err == nil {
		t.Error("writing over a directory must fail")
	}
}

func TestSplitDocsAndUnitHelpers(t *testing.T) {
	docs, headers, err := splitDocs([]byte("# just a comment\n---\nkind: Service\nmetadata:\n  name: web\n---\n\n"))
	if err != nil || len(docs) != 1 || headers[0].Kind != "Service" {
		t.Errorf("splitDocs = %v %v %v", docs, headers, err)
	}
	if _, _, err := splitDocs([]byte("kind: [unclosed")); err == nil {
		t.Error("invalid YAML must be an error")
	}
	if unitAppName("alethia/shared/x.yaml") != argocd.SharedAppName || unitAppName("alethia/services/web/web.yaml") != "svc-web" {
		t.Error("unitAppName")
	}
	if unitOfPath("alethia/odd") != "odd" {
		t.Errorf("unitOfPath of a malformed path = %q", unitOfPath("alethia/odd"))
	}
	if labelledAlethia([]byte("kind: [x")) {
		t.Error("unparseable YAML is not labelled")
	}
	h := docHeader{APIVersion: "v1", Kind: "Service"}
	if h.ref().Namespace != appNamespace || h.ref().Group != "" {
		t.Errorf("core-group ref = %+v", h.ref())
	}
}

// Two services rendering the same object differently: the first copy wins and the drift is reported.
func TestHoistSharedObjects_DifferingCopiesWarn(t *testing.T) {
	tree := map[string][]byte{
		"alethia/services/a/a.yaml": []byte("kind: ConfigMap\nmetadata:\n  name: c\ndata:\n  k: a\n"),
		"alethia/services/b/b.yaml": []byte("kind: ConfigMap\nmetadata:\n  name: c\ndata:\n  k: b\n"),
		"alethia/shared/x.yaml":     []byte("kind: Job\nmetadata:\n  name: j\n"),
	}
	warnings, err := hoistSharedObjects(tree)
	if err != nil || len(warnings) != 1 {
		t.Fatalf("want one drift warning: %v %v", warnings, err)
	}
	if _, ok := tree["alethia/services/a/a.yaml"]; ok {
		t.Error("a file left empty by the hoist is removed")
	}
	if _, err := hoistSharedObjects(map[string][]byte{"alethia/services/a/a.yaml": []byte("kind: [x")}); err == nil {
		t.Error("an unparseable render must be an error")
	}
}

func TestReconcileOwned_HeldRemovedServiceAndAccept(t *testing.T) {
	dir := t.TempDir()
	rec := ownershipRecord{Files: map[string]string{}}
	desired := map[string][]byte{"alethia/services/old/old.yaml": []byte("o\n")}
	if _, err := reconcileOwned(dir, desired, &rec); err != nil {
		t.Fatal(err)
	}
	writeFileT(t, dir, "alethia/services/old/old.yaml", "edited\n")
	res, err := reconcileOwned(dir, map[string][]byte{}, &rec)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Held) != 1 || !strings.Contains(strings.Join(res.Warnings, " "), "no longer rendered") {
		t.Errorf("an edited file of a removed service is held: %+v", res)
	}
	var out bytes.Buffer
	logReconcile(&out, reconcileResult{Written: []string{"a"}, Removed: []string{"b"}, Warnings: []string{"w"}})
	for _, want := range []string{"Rendered 1", "Removed 1", "w"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("logReconcile lacks %q: %q", want, out.String())
		}
	}
}

func TestUnifiedDiff_LargeAndTruncated(t *testing.T) {
	big := strings.Repeat("x\n", diffMaxInput+1)
	if !strings.Contains(unifiedDiff([]byte(big), []byte("y\n")), "too large") {
		t.Error("an oversized file is not diffed")
	}
	var a, b strings.Builder
	for i := 0; i < 100; i++ {
		fmt.Fprintf(&a, "a%d\n", i)
		fmt.Fprintf(&b, "b%d\n", i)
	}
	if !strings.Contains(unifiedDiff([]byte(a.String()), []byte(b.String())), "more changed line(s)") {
		t.Error("a long diff is capped")
	}
}

func TestClassifyAppsDir_Unreadable(t *testing.T) {
	if st, _, reason := classifyAppsDir(filepath.Join(t.TempDir(), "missing"), nil); st != repoByo || reason == "" {
		t.Errorf("an unreadable apps path must be left alone: %v %q", st, reason)
	}
}

// A secret binding of a service that does not render (unbuilt) is not committed: nothing reads it.
// The bound service's ExternalSecret goes with its workload.
func TestOwnedTreeFromStage_RoutesExternalSecrets(t *testing.T) {
	stage := t.TempDir()
	binding := types.ServiceBinding{Target: types.ServiceBindingTarget{Kind: "secret", Name: "k"}}
	web := imageService("web", "nginx:1.27")
	web.Bindings = []types.ServiceBinding{binding}
	unbuilt := types.ProjectServiceConfig{Name: "unbuilt", Source: types.ProjectServiceSource{Kind: "repo"}, Bindings: []types.ServiceBinding{binding}}
	writeFileT(t, stage, "web.yaml", "kind: Deployment\nmetadata:\n  name: web\n")
	writeFileT(t, stage, "web-secret-k-externalsecret.yaml", "kind: ExternalSecret\nmetadata:\n  name: web-secret-k\n")
	writeFileT(t, stage, "unbuilt-secret-k-externalsecret.yaml", "kind: ExternalSecret\nmetadata:\n  name: unbuilt-secret-k\n")
	writeFileT(t, stage, "job.yaml", "kind: Job\nmetadata:\n  name: job\n")
	vc := &types.ProjectConfig{Services: []types.ProjectServiceConfig{web, unbuilt}}
	apps, _, _ := manifestsFromServices(vc)
	tree, _, err := ownedTreeFromStage(stage, vc, apps, manifestsOptions())
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"alethia/services/web/web.yaml", "alethia/services/web/web-secret-k-externalsecret.yaml", "alethia/shared/job.yaml"} {
		if _, ok := tree[want]; !ok {
			t.Errorf("missing %s in %v", want, keysOfBytes(tree))
		}
	}
	for p := range tree {
		if strings.Contains(p, "unbuilt") {
			t.Errorf("an unrendered service's ExternalSecret was committed: %s", p)
		}
	}
	if _, _, err := ownedTreeFromStage(filepath.Join(stage, "missing"), vc, apps, manifestsOptions()); err == nil {
		t.Error("a missing stage is an error")
	}
}

// An ownership file that cannot be read stops every write and says so.
func TestGenerateAppManifests_UnreadableOwnershipChangesNothing(t *testing.T) {
	stubNoCluster(t)
	bare := newBareAppsRepo(t, map[string]string{argocd.OwnershipFile: "{"})
	n := commitCount(t, bare)
	warnings, _ := deploy(t, appsVC(bare, imageService("web", "nginx:1.27")))
	if commitCount(t, bare) != n || !strings.Contains(strings.Join(warnings, " "), "changed nothing") {
		t.Errorf("want no commit and a warning, got %v", warnings)
	}
}

// A read-only provider on a repo Alethia already manages: nothing is pushed, the reason is given.
func TestGenerateAppManifests_ReadOnlyProviderOnManagedRepo(t *testing.T) {
	stubNoCluster(t)
	bare := newBareAppsRepo(t, nil)
	deploy(t, appsVC(bare, imageService("web", "nginx:1.27")))
	n := commitCount(t, bare)
	vc := appsVC(bare, imageService("web", "nginx:1.28"))
	vc.GitProviders = map[string]string{vc.Repositories.AppsDestinationRepo: git.ProviderGitLab}
	warnings, _ := deploy(t, vc)
	if commitCount(t, bare) != n || !strings.Contains(strings.Join(warnings, " "), "cannot write this change") {
		t.Errorf("want no commit and the read-only notice, got %v", warnings)
	}
}

// A pre-split repo whose service is gone, and an object not adopted in time: the root file leaves
// git, its objects stay running and pinned, and the pending object is recorded for the next deploy.
func TestGenerateAppManifests_MigrationOrphanAndPending(t *testing.T) {
	web := imageService("web", "nginx:1.27")
	seed := flatRender(t, web)
	seed["gone.yaml"] = "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: gone\n  namespace: default\n  labels:\n    app.kubernetes.io/managed-by: alethia\n"
	bare := newBareAppsRepo(t, seed)
	m := &migrationCluster{bare: bare, t: t, adoptedBy: "apps"} // never adopted
	t.Cleanup(argocd.SetKubectlForTest(m.run))
	prev := appsMigrationOptions
	appsMigrationOptions = argocd.MigrationOptions{Timeout: time.Millisecond, Poll: time.Millisecond, Sleep: func(context.Context, time.Duration) error { return nil }}
	t.Cleanup(func() { appsMigrationOptions = prev })

	warnings, _ := deploy(t, appsVC(bare, web))
	joined := strings.Join(warnings, "\n")
	if !strings.Contains(joined, "gone.yaml") || !strings.Contains(joined, "left their objects running") {
		t.Errorf("the orphan must be reported: %v", warnings)
	}
	if !strings.Contains(joined, "not yet adopted") {
		t.Errorf("the pending objects must be reported: %v", warnings)
	}
	files := readBareRepo(t, bare)
	if _, ok := files["gone.yaml"]; ok {
		t.Error("the orphan's root file must leave git")
	}
	rec, _, err := readOwnershipBytes([]byte(files[argocd.OwnershipFile]))
	if err != nil || len(rec.PendingAdoption) == 0 {
		t.Fatalf("pending objects must be recorded: %+v %v", rec.PendingAdoption, err)
	}

	// The next deploy sweeps them once adopted.
	m.adoptedBy = "svc-web"
	deploy(t, appsVC(bare, web))
	rec, _, _ = readOwnershipBytes([]byte(readBareRepo(t, bare)[argocd.OwnershipFile]))
	if len(rec.PendingAdoption) != 0 {
		t.Errorf("the sweep must clear adopted objects: %+v", rec.PendingAdoption)
	}
}

// manifestsOptions is the minimal render options the tree mapping needs.
func manifestsOptions() manifests.Options { return manifests.Options{Namespace: appNamespace} }

// manifestsFromServices renders a project's services with manifestsOptions.
func manifestsFromServices(vc *types.ProjectConfig) ([]manifests.App, []string, []manifests.KeylessBindingDecision) {
	return manifests.FromServices(vc.Services, manifestsOptions())
}

// migrationRefs skips hooks and duplicates, and refuses an object name Kubernetes would refuse.
func TestMigrationRefs_Edges(t *testing.T) {
	hook := legacyRootFile{Name: "job.yaml", Content: []byte("apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: boot\n  annotations:\n    argocd.argoproj.io/hook: PreSync\n")}
	dup := legacyRootFile{Name: "a.yaml", Content: []byte("kind: Service\nmetadata:\n  name: web\n---\nkind: Service\nmetadata:\n  name: web\n")}
	refs, err := migrationRefs([]legacyRootFile{hook, dup}, map[string][]byte{"alethia/services/web/web.yaml": []byte("kind: Service\nmetadata:\n  name: web\n")})
	if err != nil || len(refs) != 1 || refs[0].TargetApp != "svc-web" {
		t.Fatalf("refs = %+v %v", refs, err)
	}
	bad := legacyRootFile{Name: "b.yaml", Content: []byte("kind: Service\nmetadata:\n  name: Web_Bad\n")}
	if _, err := migrationRefs([]legacyRootFile{bad}, nil); err == nil {
		t.Error("an invalid object name must be refused")
	}
	if _, err := migrationRefs([]legacyRootFile{{Name: "c.yaml", Content: []byte("kind: [x")}}, nil); err == nil {
		t.Error("an unparseable root file must be an error")
	}
	if _, err := migrationRefs(nil, map[string][]byte{"alethia/shared/x.yaml": []byte("kind: [x")}); err == nil {
		t.Error("an unparseable owned file must be an error")
	}
}

// A pre-split root file carrying a name Kubernetes would refuse stops the move before any kubectl
// call and before any push.
func TestGenerateAppManifests_MigrationRefusesHostileRootFile(t *testing.T) {
	web := imageService("web", "nginx:1.27")
	seed := flatRender(t, web)
	seed["evil.yaml"] = "kind: Deployment\nmetadata:\n  name: \"--kubeconfig=/x\"\n  labels:\n    app.kubernetes.io/managed-by: alethia\n"
	bare := newBareAppsRepo(t, seed)
	n := commitCount(t, bare)
	calls := stubNoCluster(t)
	warnings, _ := deploy(t, appsVC(bare, web))
	if commitCount(t, bare) != n || *calls != 0 {
		t.Fatalf("nothing may be pushed or run: commits %d→%d, kubectl calls %d", n, commitCount(t, bare), *calls)
	}
	if !strings.Contains(strings.Join(warnings, " "), "did not move") {
		t.Errorf("the refusal must be reported: %v", warnings)
	}
}

// A root YAML that cannot be read is treated as the customer's.
func TestClassifyAppsDir_UnreadableRootFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.Symlink(filepath.Join(dir, "nowhere"), filepath.Join(dir, "dangling.yaml")); err != nil {
		t.Skip("symlinks unavailable")
	}
	if st, _, _ := classifyAppsDir(dir, nil); st != repoByo {
		t.Errorf("state = %v, want bring-your-own", st)
	}
}
