// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// stubNoCluster makes every kubectl call fail, as on a unit-test machine, and counts them.
func stubNoCluster(t *testing.T) *int {
	t.Helper()
	n := 0
	t.Cleanup(argocd.SetKubectlForTest(func(context.Context, ...string) (string, error) {
		n++
		return "", errors.New("no cluster")
	}))
	return &n
}

// deploy runs generateAppManifests against a bare repo and fails the test on error.
func deploy(t *testing.T, vc *types.ProjectConfig) ([]string, string) {
	t.Helper()
	var out bytes.Buffer
	warnings, _, err := generateAppManifests(t.Context(), vc, nil, "tok", nil, &out, &bytes.Buffer{})
	if err != nil {
		t.Fatalf("generateAppManifests: %v\n%s", err, out.String())
	}
	return warnings, out.String()
}

// pushToBare commits `files` (path → content; "" deletes) onto the bare repo, as a person would.
func pushToBare(t *testing.T, bare string, files map[string]string) {
	t.Helper()
	parent := t.TempDir()
	work := filepath.Join(parent, "w")
	fixtureGit(t, parent, "clone", "-q", bare, work)
	for p, body := range files {
		full := filepath.Join(work, p)
		if body == "" {
			if err := os.Remove(full); err != nil {
				t.Fatal(err)
			}
			continue
		}
		writeFileT(t, work, p, body)
	}
	fixtureGit(t, work, "add", "-A")
	fixtureGit(t, work, "commit", "-q", "-m", "hand edit")
	fixtureGit(t, work, "push", "-q", "origin", "HEAD")
}

// appsVC is a project with an apps repo at bare and the given services.
func appsVC(bare string, svcs ...types.ProjectServiceConfig) *types.ProjectConfig {
	vc := &types.ProjectConfig{ProjectName: "acme"}
	vc.Repositories.AppsDestinationRepo = "file://" + bare
	vc.Services = svcs
	return vc
}

// GP-D1-08 acceptance, in the repository: after the first deploy, change web's replicas and an env
// var and deploy again. Exactly web's owned file changes, in one new commit; api's file and every
// file the customer owns are untouched.
func TestGenerateAppManifests_ReRendersEveryChange(t *testing.T) {
	stubNoCluster(t)
	bare := newBareAppsRepo(t, nil)
	web := imageService("web", "nginx:1.27")
	api := imageService("api", "api:1.0")
	deploy(t, appsVC(bare, web, api))
	first := readBareRepo(t, bare)

	// The customer adds their own files, including YAML at the root and under alethia/'s sibling.
	pushToBare(t, bare, map[string]string{"extra.yaml": "kind: ConfigMap\n", "docs/notes.md": "mine\n"})
	before := commitCount(t, bare)

	web.Replicas = 5
	web.Env = []types.ServiceEnvVar{{Name: "FEATURE", Value: "on"}}
	warnings, _ := deploy(t, appsVC(bare, web, api))
	if len(warnings) != 0 {
		t.Fatalf("no warnings expected, got %v", warnings)
	}
	after := readBareRepo(t, bare)
	if commitCount(t, bare) != before+1 {
		t.Fatalf("want exactly one new commit, got %d → %d", before, commitCount(t, bare))
	}
	webFile := "alethia/services/web/web.yaml"
	if !strings.Contains(after[webFile], "replicas: 5") || !strings.Contains(after[webFile], `"FEATURE"`) {
		t.Errorf("web was not re-rendered:\n%s", after[webFile])
	}
	if after["alethia/services/api/api.yaml"] != first["alethia/services/api/api.yaml"] {
		t.Error("api's file changed although api did not")
	}
	if after["extra.yaml"] != "kind: ConfigMap\n" || after["docs/notes.md"] != "mine\n" {
		t.Error("a customer-owned file was touched")
	}

	// A deploy with no change writes nothing.
	n := commitCount(t, bare)
	deploy(t, appsVC(bare, web, api))
	if commitCount(t, bare) != n {
		t.Error("an unchanged render must not commit")
	}
}

// A-66: one prebuilt-image service and one repo-built service. The first deploy runs before the
// build, so only the prebuilt one renders; the chained deploy after the build must write the second.
// The write-once generator found manifests present and left it unwritten.
func TestGenerateAppManifests_MixedPrebuiltAndBuiltServices(t *testing.T) {
	stubNoCluster(t)
	bare := newBareAppsRepo(t, nil)
	worker := imageService("worker", "ghcr.io/acme/worker:1.2.3")
	api := types.ProjectServiceConfig{
		Name:   "api",
		Source: types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/acme/api"},
		Ports:  []types.ServicePort{{ContainerPort: 9000}},
	}
	warnings, _ := deploy(t, appsVC(bare, worker, api))
	if !strings.Contains(strings.Join(warnings, " "), "not built yet") {
		t.Errorf("the unbuilt service must be reported: %v", warnings)
	}
	files := readBareRepo(t, bare)
	if _, ok := files["alethia/services/worker/worker.yaml"]; !ok {
		t.Fatalf("prebuilt service not written: %v", keysOf(files))
	}
	workerBefore := files["alethia/services/worker/worker.yaml"]

	api.ResolvedImage = "123.dkr.ecr.us-east-1.amazonaws.com/api@sha256:abc123"
	deploy(t, appsVC(bare, worker, api))
	files = readBareRepo(t, bare)
	if !strings.Contains(files["alethia/services/api/api.yaml"], "api@sha256:abc123") {
		t.Fatalf("the repo-built service was not written after its build: %v", keysOf(files))
	}
	if files["alethia/services/worker/worker.yaml"] != workerBefore {
		t.Error("the prebuilt service's file changed although it did not")
	}
}

// "Must fail well": a hand edit to an Alethia-owned file is reported with a diff and its service is
// held, never overwritten; another service still re-renders; "accept" lets Alethia write it again.
func TestGenerateAppManifests_HandEditIsReportedNotOverwritten(t *testing.T) {
	stubNoCluster(t)
	bare := newBareAppsRepo(t, nil)
	web := imageService("web", "nginx:1.27")
	api := imageService("api", "api:1.0")
	deploy(t, appsVC(bare, web, api))
	webFile := "alethia/services/web/web.yaml"
	edited := strings.Replace(readBareRepo(t, bare)[webFile], "replicas: 2", "replicas: 9", 1)
	pushToBare(t, bare, map[string]string{webFile: edited})

	web.Source.Image = "nginx:1.28"
	api.Source.Image = "api:2.0"
	warnings, _ := deploy(t, appsVC(bare, web, api))
	files := readBareRepo(t, bare)
	if files[webFile] != edited {
		t.Fatalf("the hand-edited file was overwritten:\n%s", files[webFile])
	}
	joined := strings.Join(warnings, "\n")
	for _, want := range []string{"alethia/services/web", "changed by hand", "-", "replicas: 9", "+", "nginx:1.28", `"accept"`} {
		if !strings.Contains(joined, want) {
			t.Errorf("warning lacks %q:\n%s", want, joined)
		}
	}
	if !strings.Contains(files["alethia/services/api/api.yaml"], "api:2.0") {
		t.Error("an unrelated service must still re-render")
	}

	// Accept: the person sets the entry to "accept"; the next deploy overwrites once and re-records.
	rec, _, err := readOwnershipBytes([]byte(files[argocd.OwnershipFile]))
	if err != nil {
		t.Fatal(err)
	}
	rec.Files[webFile] = acceptDigest
	pushToBare(t, bare, map[string]string{argocd.OwnershipFile: string(mustOwnershipJSON(t, rec))})
	warnings, _ = deploy(t, appsVC(bare, web, api))
	if len(warnings) != 0 {
		t.Errorf("accepted: no warnings expected, got %v", warnings)
	}
	files = readBareRepo(t, bare)
	if !strings.Contains(files[webFile], "nginx:1.28") {
		t.Errorf("accept did not let Alethia overwrite:\n%s", files[webFile])
	}
}

// readOwnershipBytes parses an ownership file's bytes through readOwnership.
func readOwnershipBytes(b []byte) (ownershipRecord, bool, error) {
	dir, err := os.MkdirTemp("", "own-*")
	if err != nil {
		return ownershipRecord{}, false, err
	}
	defer os.RemoveAll(dir)
	full := filepath.Join(dir, filepath.FromSlash(argocd.OwnershipFile))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return ownershipRecord{}, false, err
	}
	if err := os.WriteFile(full, b, 0o644); err != nil {
		return ownershipRecord{}, false, err
	}
	return readOwnership(dir)
}

// mustOwnershipJSON renders a record the way writeOwnership does.
func mustOwnershipJSON(t *testing.T, rec ownershipRecord) []byte {
	t.Helper()
	dir := t.TempDir()
	if err := writeOwnership(dir, rec); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(argocd.OwnershipFile)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// reconcileOwned never writes outside the owned tree, never overwrites a file it does not own, and
// removes the files of a service that is gone.
func TestReconcileOwned_Rules(t *testing.T) {
	dir := t.TempDir()
	rec := ownershipRecord{Files: map[string]string{}}
	desired := map[string][]byte{
		"alethia/services/web/web.yaml": []byte("a\n"),
		"alethia/services/old/old.yaml": []byte("o\n"),
	}
	if _, err := reconcileOwned(dir, desired, &rec); err != nil {
		t.Fatal(err)
	}
	// A path outside the tree is refused.
	if _, err := reconcileOwned(dir, map[string][]byte{"../evil.yaml": []byte("x")}, &rec); err == nil {
		t.Error("a path outside alethia/ must be refused")
	}
	// A file at an owned path that the record does not list is the customer's.
	writeFileT(t, dir, "alethia/services/new/new.yaml", "theirs\n")
	delete(desired, "alethia/services/old/old.yaml")
	desired["alethia/services/new/new.yaml"] = []byte("ours\n")
	res, err := reconcileOwned(dir, desired, &rec)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "alethia/services/new/new.yaml")); string(b) != "theirs\n" {
		t.Error("a file Alethia does not own was overwritten")
	}
	if len(res.Held) != 1 || res.Held[0] != "services/new" {
		t.Errorf("held = %v", res.Held)
	}
	if _, err := os.Stat(filepath.Join(dir, "alethia/services/old/old.yaml")); !os.IsNotExist(err) {
		t.Error("a removed service's owned file must be removed")
	}
	if !strings.Contains(strings.Join(res.Warnings, " "), "keep running") {
		t.Errorf("removing a service must say its workloads keep running: %v", res.Warnings)
	}
}

// An ownership file listing a path outside the tree is refused as a whole.
func TestReadOwnership_RefusesEscapingEntries(t *testing.T) {
	for _, p := range []string{"../x.yaml", "README.md", "alethia/services/../../x", "/etc/passwd", "alethia/ownership.json"} {
		body := fmt.Sprintf(`{"schema":%q,"files":{%q:""}}`, ownershipSchema, p)
		if _, _, err := readOwnershipBytes([]byte(body)); err == nil {
			t.Errorf("entry %q must be refused", p)
		}
	}
}

// Two keyless services both render the shared ServiceAccount; it is hoisted into the shared unit
// once, so two Applications never fight over it.
func TestHoistSharedObjects(t *testing.T) {
	sa := "apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: alethia-app\n  namespace: default"
	dep := func(n string) string {
		return "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: " + n + "\n  namespace: default"
	}
	tree := map[string][]byte{
		"alethia/services/a/a.yaml": []byte(sa + "\n---\n" + dep("a") + "\n"),
		"alethia/services/b/b.yaml": []byte(sa + "\n---\n" + dep("b") + "\n"),
	}
	warnings, err := hoistSharedObjects(tree)
	if err != nil || len(warnings) != 0 {
		t.Fatalf("hoist: %v %v", err, warnings)
	}
	if strings.Contains(string(tree["alethia/services/a/a.yaml"]), "ServiceAccount") || strings.Contains(string(tree["alethia/services/b/b.yaml"]), "ServiceAccount") {
		t.Error("the shared object must leave both service files")
	}
	if !strings.Contains(string(tree["alethia/shared/serviceaccount-alethia-app.yaml"]), "name: alethia-app") {
		t.Errorf("the shared object must land in the shared unit once: %v", keysOfBytes(tree))
	}
}

// keysOfBytes lists a tree's paths.
func keysOfBytes(m map[string][]byte) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func TestClassifyAppsDir(t *testing.T) {
	names := map[string]bool{"web.yaml": true}
	cases := []struct {
		name  string
		files map[string]string
		want  repoState
	}{
		{"empty", nil, repoFresh},
		{"non-yaml only", map[string]string{"README.md": "x"}, repoFresh},
		{"managed", map[string]string{argocd.OwnershipFile: "{}"}, repoManaged},
		{"pre-split file by name", map[string]string{"web.yaml": "kind: Deployment\n"}, repoLegacy},
		{"pre-split file by label", map[string]string{"gone.yaml": "kind: Deployment\nmetadata:\n  name: gone\n  labels:\n    app.kubernetes.io/managed-by: alethia\n"}, repoLegacy},
		{"customer yaml", map[string]string{"web.yaml": "x", "theirs.yaml": "kind: Deployment\n"}, repoByo},
		{"alethia dir without ownership", map[string]string{"alethia/x.txt": "x"}, repoByo},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			for p, b := range c.files {
				writeFileT(t, dir, p, b)
			}
			if got, _, _ := classifyAppsDir(dir, names); got != c.want {
				t.Errorf("state = %v, want %v", got, c.want)
			}
		})
	}
}

// A diff carried in a deploy warning never echoes a credential a person pasted into a file.
func TestUnifiedDiff_RedactsCredentials(t *testing.T) {
	repo := "env:\n  - name: \"DB_PASSWORD\"\n    value: \"hunter2\"\n  apiToken: abc123\nreplicas: 9\n"
	ours := "env:\nreplicas: 2\n"
	d := unifiedDiff([]byte(repo), []byte(ours))
	for _, leak := range []string{"hunter2", "abc123"} {
		if strings.Contains(d, leak) {
			t.Errorf("diff leaks %q:\n%s", leak, d)
		}
	}
	if !strings.Contains(d, "replicas: 9") || !strings.Contains(d, "replicas: 2") {
		t.Errorf("diff lost the real change:\n%s", d)
	}
}

// flatRender is what the pre-split writer committed at the root for these services.
func flatRender(t *testing.T, svcs ...types.ProjectServiceConfig) map[string]string {
	t.Helper()
	apps, _, _ := manifests.FromServices(svcs, manifests.Options{Namespace: appNamespace, RunnerImage: ""})
	files, err := manifests.GenerateManifests(apps)
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// migrationCluster is a kubectl stand-in for the move of a pre-split repo. It answers adoption reads
// with `adoptedBy`, and records, for every call, how many commits the apps repo held at that moment —
// which is how the test proves that every pin landed BEFORE the push and every unpin AFTER it.
type migrationCluster struct {
	bare      string
	t         *testing.T
	adoptedBy string
	failPin   bool
	calls     []string
}

// run implements argocd.Kubectl.
func (m *migrationCluster) run(_ context.Context, args ...string) (string, error) {
	call := fmt.Sprintf("[commits=%d] %s", commitCount(m.t, m.bare), strings.Join(args, " "))
	m.calls = append(m.calls, call)
	if m.failPin && args[0] == "annotate" && strings.Contains(strings.Join(args, " "), "Prune=false") {
		return "", errors.New("forbidden")
	}
	if args[0] == "get" && len(args) > 2 {
		return fmt.Sprintf(`{"metadata":{"labels":{%q:"true"},"annotations":{"argocd.argoproj.io/tracking-id":%q,"argocd.argoproj.io/sync-options":"Prune=false"}}}`,
			argocd.MigrationPinLabel, m.adoptedBy+":x/y:default/"+args[2]), nil
	}
	return "", nil
}

// An existing project whose services sit in the single `apps` Application at the repo root moves to
// one Application per service, in the prune-safe order, and nothing the customer owns moves.
func TestGenerateAppManifests_MigratesPreSplitRepoInSafeOrder(t *testing.T) {
	web := imageService("web", "nginx:1.27")
	seed := flatRender(t, web)
	seed["notes.md"] = "mine\n"
	bare := newBareAppsRepo(t, seed)
	seeded := commitCount(t, bare)

	m := &migrationCluster{bare: bare, t: t, adoptedBy: "svc-web"}
	t.Cleanup(argocd.SetKubectlForTest(m.run))
	prev := appsMigrationOptions
	appsMigrationOptions = argocd.MigrationOptions{Timeout: time.Second, Poll: time.Millisecond, Sleep: func(context.Context, time.Duration) error { return nil }}
	t.Cleanup(func() { appsMigrationOptions = prev })

	warnings, _ := deploy(t, appsVC(bare, web))
	if len(warnings) != 0 {
		t.Fatalf("an unchanged pre-split repo moves cleanly, got %v", warnings)
	}
	files := readBareRepo(t, bare)
	if _, ok := files["web.yaml"]; ok {
		t.Error("the root file must move out of the root")
	}
	if files["alethia/services/web/web.yaml"] != seed["web.yaml"] {
		t.Error("the moved file must carry the same objects")
	}
	if files["notes.md"] != "mine\n" {
		t.Error("a customer file moved")
	}
	if commitCount(t, bare) != seeded+1 {
		t.Errorf("want one move commit, got %d → %d", seeded, commitCount(t, bare))
	}

	// The order, as the cluster saw it.
	joined := strings.Join(m.calls, "\n")
	hold := fmt.Sprintf(`[commits=%d] patch applications.argoproj.io apps -n argocd --type merge -p {"spec":{"syncPolicy":{"automated":{"prune":false}}}}`, seeded)
	if m.calls[0] != hold {
		t.Fatalf("first call must hold pruning before git changes, got %q", m.calls[0])
	}
	for _, c := range m.calls {
		isPin := strings.Contains(c, "Prune=false") && strings.Contains(c, " annotate ")
		if isPin && !strings.HasPrefix(c, fmt.Sprintf("[commits=%d]", seeded)) {
			t.Errorf("a pin landed after the push: %q", c)
		}
		if strings.Contains(c, "sync-options-") && !strings.HasPrefix(c, fmt.Sprintf("[commits=%d]", seeded+1)) {
			t.Errorf("a pin came off before the push: %q", c)
		}
	}
	for _, want := range []string{"deployment.apps web -n default argocd.argoproj.io/sync-options=Prune=false", "service web -n default argocd.argoproj.io/sync-options=Prune=false", "application-set-refresh=true"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing kubectl call %q:\n%s", want, joined)
		}
	}
	if !strings.HasSuffix(m.calls[len(m.calls)-1], `{"spec":{"syncPolicy":{"automated":{"prune":true}}}}`) {
		t.Errorf("last call must release pruning, got %q", m.calls[len(m.calls)-1])
	}
}

// If a live object cannot be protected, the repository is not changed at all.
func TestGenerateAppManifests_MigrationNeverPushesUnprotected(t *testing.T) {
	web := imageService("web", "nginx:1.27")
	bare := newBareAppsRepo(t, flatRender(t, web))
	seeded := commitCount(t, bare)
	m := &migrationCluster{bare: bare, t: t, failPin: true}
	t.Cleanup(argocd.SetKubectlForTest(m.run))

	warnings, _ := deploy(t, appsVC(bare, web))
	if commitCount(t, bare) != seeded {
		t.Fatal("the repository changed although an object could not be pinned")
	}
	if !strings.Contains(strings.Join(warnings, " "), "changed nothing") {
		t.Errorf("the refusal must be reported: %v", warnings)
	}
	if _, ok := readBareRepo(t, bare)["web.yaml"]; !ok {
		t.Error("the root file must still be there")
	}
}

// A pre-split root file that differs from the current render may hold a hand edit made while
// Alethia never re-rendered: its bytes move unchanged and its service is held and reported.
func TestGenerateAppManifests_MigrationHoldsAChangedRootFile(t *testing.T) {
	web := imageService("web", "nginx:1.27")
	seed := flatRender(t, web)
	edited := strings.Replace(seed["web.yaml"], "replicas: 2", "replicas: 7", 1)
	bare := newBareAppsRepo(t, map[string]string{"web.yaml": edited})
	m := &migrationCluster{bare: bare, t: t, adoptedBy: "svc-web"}
	t.Cleanup(argocd.SetKubectlForTest(m.run))
	prev := appsMigrationOptions
	appsMigrationOptions = argocd.MigrationOptions{Timeout: time.Second, Sleep: func(context.Context, time.Duration) error { return nil }}
	t.Cleanup(func() { appsMigrationOptions = prev })

	warnings, _ := deploy(t, appsVC(bare, web))
	files := readBareRepo(t, bare)
	if files["alethia/services/web/web.yaml"] != edited {
		t.Errorf("a changed root file must move byte for byte:\n%s", files["alethia/services/web/web.yaml"])
	}
	if !strings.Contains(strings.Join(warnings, "\n"), "replicas: 7") {
		t.Errorf("the hold must be reported with a diff: %v", warnings)
	}
}
