// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
	"github.com/alethialabs-io/alethialabs/packages/core/categories"
	"github.com/alethialabs-io/alethialabs/packages/core/git"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/selfimage"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

// generateAppManifests renders the project's FIRST-CLASS services (vc.Services — the W1 canvas
// model) into the files Alethia OWNS in the apps (GitOps) repo, and commits them on EVERY deploy, so
// a changed setting or a new image reaches the cluster (#10677). Before this the files were written
// once, into an empty repo, and never again: a second version never shipped, and a project with one
// prebuilt and one repo-built service never got the second one written (A-66).
//
// What Alethia owns is decided from the repository itself (apps_ownership.go): the files listed in
// <apps_path>/alethia/ownership.json, all under <apps_path>/alethia/. Each service renders into its
// own directory, alethia/services/<service>/, which the `apps-services` ApplicationSet turns into its
// own Argo CD Application (infra/templates/argocd/user-apps.yaml); project-wide objects go to
// alethia/shared/. Files the customer owns — everything else — are never written, and a hand edit to
// an owned file is reported with a diff and its service held back, never silently overwritten.
//
// The repo is classified before anything is written:
//   - ownership file present → re-render what Alethia owns;
//   - nothing there yet → render;
//   - only the files the pre-split writer put at the root → move them into the owned tree, with the
//     ordered, prune-safe migration in argocd/apps_units.go, so no running workload is deleted;
//   - anything else → bring-your-own: NOTHING is written, exactly as before.
//
// Images are REAL (W2): each service renders with its ResolvedImage (the BUILD job's digest URI) or
// its prebuilt Source.Image — never a fabricated ":latest". Unrenderable services (unbuilt, or a
// workload type without a template yet) are reported, not silently dropped.
//
// Returns `warnings`: non-fatal issues (a skipped service, an unresolved binding endpoint, an
// unsatisfiable credential facet, a held hand edit) that the caller attaches to GitopsStatus. A
// bring-your-own repo returns no warnings: the customer's manifests own the deploy.
// `facts` are the post-apply infra facts (argocd.BuildFromOutputs). They are needed only to decide
// whether a project secret backed by a CROSS-ACCOUNT keyless secret manager is readable. nil is safe:
// no cross-account secret binding resolves (fail-closed).
//
// Returns `keyless`: the per-binding keyless decision record (#1511), forwarded by the runner to
// execution_metadata["keyless_bindings"]. It exists only on the GitOps path, because that is the only
// path on which our render reaches a cluster at all.
func generateAppManifests(ctx context.Context, vc *types.ProjectConfig, outputs map[string]interface{}, token string, facts *argocd.InfraFacts, stdout, stderr io.Writer) (warnings []string, keyless []manifests.KeylessBindingDecision, err error) {
	if vc.Repositories.AppsDestinationRepo == "" || token == "" {
		return nil, nil, nil
	}
	// Normalize the tofu outputs to string values so the pure renderer can resolve a service's
	// W3 binding endpoints (a database's endpoint, etc.) into concrete env values.
	strOutputs := make(map[string]string, len(outputs))
	for k, v := range outputs {
		if s, ok := v.(string); ok {
			strOutputs[k] = s
		}
	}
	// A private, non-native registry connector (dockerhub/ghcr/…) creates a dockerconfigjson pull
	// secret; attach it to every generated app pod so the kubelet can actually authenticate the pull.
	var pullSecrets []string
	if s := categories.DominantRegistryPullSecret(vc); s != "" {
		pullSecrets = []string{s}
	}
	// The single source of truth for secret-kind bindings, shared by BOTH binding lanes below so they
	// never disagree about which secret bindings are satisfiable (fail-closed).
	secretStores := secretStoreRefs(vc, facts)
	mopts := manifests.Options{
		Namespace:        appNamespace,
		Domain:           vc.DNS.DomainName,
		Outputs:          strOutputs,
		Provider:         string(vc.Provider), // selects the per-cloud tofu endpoint output keys (#711)
		EnvironmentID:    vc.EnvironmentID,    // names a secret variable's store entry (#10684)
		Databases:        vc.Databases,        // lookup source for a binding target's iam_auth (#722)
		RunnerImage:      selfimage.Ref(),     // the db-authproxy / db-bootstrap sidecar image (#1787)
		ImagePullSecrets: pullSecrets,
		SecretStores:     secretStores,                      // secret-kind binding → pluggable SaaS store (runtime-read, #1207)
		IngressGroup:     albIngressGroup(vc.EnvironmentID), // one shared ALB per environment on AWS (#10685)
	}
	// Ingresses already on the cluster in the pre-#10685 shape keep it (manifests.keepsLegacyIngress):
	// an upgrade never moves a live hostname to another load balancer.
	mopts.LegacyIngresses, mopts.LegacyIngressesUnread = liveLegacyIngresses(string(vc.Provider), stderr)
	apps, skipped, keylessDecisions := manifests.FromServices(vc.Services, mopts)
	keyless = keylessDecisions
	for _, reason := range skipped {
		fmt.Fprintf(stdout, "Manifest generation skipped %s\n", reason)
	}
	warnings = append(warnings, skipped...)
	for _, d := range keyless {
		fmt.Fprintf(stdout, "Keyless DB binding %s→%s/%s (%s): %s — %s\n",
			d.Service, d.TargetKind, d.TargetName, d.Engine, d.Status, d.Reason)
	}
	if len(apps) == 0 {
		return warnings, keyless, nil // no renderable services (but report why they were skipped)
	}

	// Render the pure lanes into a flat staging directory, under the SAME file names the pre-split
	// writer used at the repo root. Those names are how a pre-split repo is recognised, and the flat
	// bytes are what a pre-split file is compared with before it is moved. Their log lines are held
	// until the repo is known not to be bring-your-own, as before.
	stage, err := os.MkdirTemp("", "alethia-render-*")
	if err != nil {
		return warnings, keyless, err
	}
	defer os.RemoveAll(stage)
	var stageLog bytes.Buffer
	written, err := manifests.WriteManifests(stage, apps)
	if err != nil {
		return warnings, keyless, err
	}
	esSkips, esCount, err := writeBindingExternalSecrets(stage, vc, strOutputs, secretStores, &stageLog)
	if err != nil {
		return warnings, keyless, err
	}
	jobSkips, jobCount, err := writeBootstrapJobs(stage, vc, mopts, &stageLog)
	if err != nil {
		return warnings, keyless, err
	}
	legacyNames := map[string]bool{registryRefresherFile: true}
	if entries, rerr := os.ReadDir(stage); rerr == nil {
		for _, e := range entries {
			legacyNames[e.Name()] = true
		}
	}

	dir, err := os.MkdirTemp("", "alethia-apps-*")
	if err != nil {
		return warnings, keyless, err
	}
	defer os.RemoveAll(dir)

	repo := git.NewGITWithToken(vc.Repositories.AppsDestinationRepo, dir, false, token, gitProviderFor(vc, vc.Repositories.AppsDestinationRepo))
	if err := repo.Clone(ctx, "", false); err != nil {
		return warnings, keyless, fmt.Errorf("clone apps repo: %w", err)
	}

	// The manifests go where ArgoCD syncs: the repo root, or apps_path inside it (#7977).
	target, err := appsDir(dir, vc.Repositories.AppsPath)
	if err != nil {
		return warnings, keyless, fmt.Errorf("apps_path is not a usable repo subpath: %w", err)
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return warnings, keyless, fmt.Errorf("create apps_path in the apps repo: %w", err)
	}

	state, legacy, byoReason := classifyAppsDir(target, legacyNames)
	if state == repoByo {
		fmt.Fprintf(stdout, "Apps repo holds manifests Alethia does not own — leaving it untouched (bring-your-own): %s.\n", byoReason)
		// BYO owns the manifests; our render — its warnings AND its keyless decisions — doesn't apply.
		return nil, nil, nil
	}

	// A provider whose linked token cannot push (#6641): nothing is pushed, the deploy goes on, and the
	// operator is told. The render's warnings and keyless decisions are dropped: none of it ships.
	if provider := gitProviderFor(vc, vc.Repositories.AppsDestinationRepo); !scaffoldPushCapable(provider) {
		notice := readOnlyScaffoldNotice(provider, vc.Repositories.AppsPath, apps)
		if state != repoFresh {
			notice = fmt.Sprintf("Alethia cannot write this change to the apps repository: the linked %s account can read it but not push to it. "+
				"The cluster keeps running what the repository already holds.", providerDisplayName(provider))
		}
		fmt.Fprintln(stdout, notice)
		return []string{notice}, nil, nil
	}
	_, _ = io.Copy(stdout, &stageLog)
	warnings = append(warnings, esSkips...)
	warnings = append(warnings, jobSkips...)

	// The registry refresher seeds a Secret in the cluster as a side effect, so it renders only once
	// the repo is known to be one Alethia writes.
	refSkips, err := writeRegistryRefresher(stage, vc, strOutputs, stdout)
	if err != nil {
		return warnings, keyless, err
	}
	warnings = append(warnings, refSkips...)

	desired, layoutWarnings, err := ownedTreeFromStage(stage, vc, apps, mopts)
	if err != nil {
		return warnings, keyless, err
	}
	warnings = append(warnings, layoutWarnings...)

	rec, _, err := readOwnership(target)
	if err != nil {
		msg := fmt.Sprintf("Alethia changed nothing in the apps repository: %v. Fix or remove the file and deploy again.", err)
		fmt.Fprintln(stdout, msg)
		return append(warnings, msg), keyless, nil
	}

	commitAndPush := func(message string) error {
		dirty, derr := repo.IsDirty()
		if derr != nil {
			return derr
		}
		if !dirty {
			return nil
		}
		if err := repo.AddAndCommit(message); err != nil {
			return fmt.Errorf("commit generated manifests: %w", err)
		}
		if err := repo.Push(ctx); err != nil {
			return fmt.Errorf("push generated manifests: %w", err)
		}
		return nil
	}

	if state == repoLegacy {
		migWarnings, merr := migrateLegacyRoot(ctx, target, stage, legacy, desired, &rec, commitAndPush, stdout)
		warnings = append(warnings, migWarnings...)
		if merr != nil {
			return warnings, keyless, merr
		}
	} else {
		res, rerr := reconcileOwned(target, desired, &rec)
		if rerr != nil {
			return warnings, keyless, rerr
		}
		logReconcile(stdout, res)
		warnings = append(warnings, res.Warnings...)
		if len(rec.PendingAdoption) > 0 {
			rec.PendingAdoption = argocd.SweepAdoptedPins(ctx, rec.PendingAdoption, stdout)
		}
		if err := writeOwnership(target, rec); err != nil {
			return warnings, keyless, err
		}
		if err := commitAndPush("chore: render app manifests (alethia)"); err != nil {
			return warnings, keyless, err
		}
	}
	fmt.Fprintf(stdout, "Rendered %d app manifest(s)%s%s for the GitOps repo: %s\n",
		len(written), esCountSuffix(esCount), jobCountSuffix(jobCount), strings.Join(written, ", "))
	return warnings, keyless, nil
}

// registryRefresherFile is the file writeRegistryRefresher writes.
const registryRefresherFile = "registry-pull-refresher.yaml"

// appsMigrationOptions bound the adoption wait of a pre-split repo's move. A var so tests can make
// the wait instant.
var appsMigrationOptions = argocd.MigrationOptions{}

// ownedTreeFromStage maps the flat staged render onto the owned tree: each app's file and its binding
// ExternalSecrets into alethia/services/<service>/, everything project-wide into alethia/shared/, then
// hoists any object two services both declare into shared. Keys are paths relative to the apps path.
func ownedTreeFromStage(stage string, vc *types.ProjectConfig, apps []manifests.App, mopts manifests.Options) (map[string][]byte, []string, error) {
	flat := map[string][]byte{}
	entries, err := os.ReadDir(stage)
	if err != nil {
		return nil, nil, err
	}
	for _, e := range entries {
		b, rerr := os.ReadFile(filepath.Join(stage, e.Name()))
		if rerr != nil {
			return nil, nil, rerr
		}
		flat[e.Name()] = b
	}
	placed := map[string]string{} // flat name → tree path
	rendered := map[string]bool{}
	for _, a := range apps {
		rendered[a.Name] = true
		placed[a.Name+".yaml"] = argocd.OwnedServicesDir + "/" + unitDirName(a.Name) + "/" + a.Name + ".yaml"
	}
	// A service's ExternalSecrets go with its workload. Which app a service became is asked of the
	// renderer (one service at a time) rather than re-derived, so the name rule lives in one place.
	dropped := map[string]bool{}
	for _, s := range vc.Services {
		single, _, _ := manifests.FromServices([]types.ProjectServiceConfig{s}, mopts)
		unit := ""
		if len(single) == 1 && rendered[single[0].Name] {
			unit = unitDirName(single[0].Name)
		}
		for _, b := range s.Bindings {
			name := manifests.BindingSecretName(s.Name, b.Target) + "-externalsecret.yaml"
			if _, ok := flat[name]; !ok {
				continue
			}
			if unit == "" {
				dropped[name] = true // no workload of this service ships, so nothing reads it
				continue
			}
			placed[name] = argocd.OwnedServicesDir + "/" + unit + "/" + name
		}
	}
	tree := map[string][]byte{}
	for name, b := range flat {
		if dropped[name] {
			continue
		}
		p, ok := placed[name]
		if !ok {
			p = argocd.OwnedSharedDir + "/" + name
		}
		tree[p] = b
	}
	warnings, err := hoistSharedObjects(tree)
	return tree, warnings, err
}

// migrateLegacyRoot moves a pre-split repo's root files into the owned tree and pushes it with the
// prune-safe order in argocd.RunAppsMigration. A root file whose bytes are exactly what the current
// render produces under the old layout is Alethia's own and current: its service is simply rendered
// fresh. One that differs may hold a hand edit made while Alethia never re-rendered, so its bytes
// are moved unchanged and its service is held and reported, never overwritten. A root file whose
// service is gone is removed from git and its objects are pinned and left running.
func migrateLegacyRoot(ctx context.Context, target, stage string, legacy []legacyRootFile, desired map[string][]byte, rec *ownershipRecord, commitAndPush func(string) error, stdout io.Writer) ([]string, error) {
	var warnings []string
	effective := make(map[string][]byte, len(desired))
	for p, b := range desired {
		effective[p] = b
	}
	byBase := map[string]string{}
	for p := range desired {
		byBase[path.Base(p)] = p
	}
	// The flat render is what the pre-split writer would write today under the same name; a root
	// file equal to it is Alethia's own and current.
	stageFlat := func(name string) []byte {
		b, err := os.ReadFile(filepath.Join(stage, name))
		if err != nil {
			return nil
		}
		return b
	}
	var orphans []string
	for _, f := range legacy {
		if err := os.Remove(filepath.Join(target, f.Name)); err != nil {
			return warnings, err
		}
		dest, ok := byBase[f.Name]
		if !ok {
			orphans = append(orphans, f.Name)
			continue
		}
		if bytes.Equal(f.Content, stageFlat(f.Name)) {
			continue
		}
		full := filepath.Join(target, filepath.FromSlash(dest))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return warnings, err
		}
		if err := os.WriteFile(full, f.Content, 0o644); err != nil {
			return warnings, err
		}
		rec.Files[dest] = "" // moved, not rendered: a later edit cannot be told from this one
		effective[dest] = f.Content
	}
	res, err := reconcileOwned(target, desired, rec)
	if err != nil {
		return warnings, err
	}
	logReconcile(stdout, res)
	warnings = append(warnings, res.Warnings...)
	if err := writeOwnership(target, *rec); err != nil {
		return warnings, err
	}
	refs, err := migrationRefs(legacy, effective)
	if err != nil {
		msg := fmt.Sprintf("Alethia did not move the apps repository's root files into %s/: %v", argocd.OwnedTreeDir, err)
		fmt.Fprintln(stdout, msg)
		return append(warnings, msg), nil
	}
	fmt.Fprintf(stdout, "Moving %d Alethia-written root file(s) into %s/ (one Argo CD Application per service); %d live object(s) are protected from pruning during the move.\n",
		len(legacy), argocd.OwnedTreeDir, len(refs))
	mres, merr := argocd.RunAppsMigration(ctx, refs, func() error {
		return commitAndPush("chore: move Alethia-owned app manifests into alethia/ (one Argo CD Application per service)")
	}, appsMigrationOptions, stdout)
	if merr != nil {
		msg := fmt.Sprintf("Alethia did not move the apps repository's root files into %s/, and changed nothing: %v", argocd.OwnedTreeDir, merr)
		fmt.Fprintln(stdout, msg)
		return append(warnings, msg), nil
	}
	if len(orphans) > 0 || len(mres.Orphans) > 0 {
		names := make([]string, 0, len(mres.Orphans))
		for _, o := range mres.Orphans {
			names = append(names, o.String())
		}
		warnings = append(warnings, fmt.Sprintf(
			"Root file(s) %s belong to services that are no longer in the project. Alethia removed them from git and left their objects running (%s); remove those objects when you are sure nothing uses them.",
			strings.Join(orphans, ", "), strings.Join(names, ", ")))
	}
	if len(mres.Pending) > 0 {
		rec.PendingAdoption = mres.Pending
		if err := writeOwnership(target, *rec); err != nil {
			return warnings, err
		}
		if err := commitAndPush("chore: record objects awaiting adoption by their Argo CD Application (alethia)"); err != nil {
			return warnings, err
		}
		warnings = append(warnings, fmt.Sprintf(
			"%d object(s) were not yet adopted by their own Argo CD Application; they stay protected from pruning and the next deploy finishes the move.", len(mres.Pending)))
	}
	return warnings, nil
}

// appsDir is the directory in the cloned apps repo that ArgoCD syncs, and so the one generated
// manifests belong in: the root when apps_path is empty or ".", otherwise apps_path under it. The
// path is validated with the same rule the ArgoCD templates apply (argocd.ValidateAppsPath), so a
// value that could escape the clone ("../x", an absolute path) is refused, never joined.
func appsDir(repoRoot, appsPath string) (string, error) {
	p := strings.TrimSpace(appsPath)
	if err := argocd.ValidateAppsPath(p); err != nil {
		return "", err
	}
	if p == "" || p == "." {
		return repoRoot, nil
	}
	return filepath.Join(repoRoot, filepath.FromSlash(p)), nil
}

// scaffoldPushCapable reports whether the token the console issued for the apps repo can push the
// manifest scaffold. Only the GitHub link holds a push scope: the GitLab link asks for
// `read_repository` and the Bitbucket link for `repository`, both read-only, and the console keeps
// them that way on purpose (#6599, apps/console/lib/git/gitops-support.ts). An empty provider means
// a console that predates naming one; it gets the push it always got, so that behaviour is unchanged.
func scaffoldPushCapable(provider string) bool {
	switch provider {
	case git.ProviderGitLab, git.ProviderBitbucket:
		return false
	default:
		return true
	}
}

// readOnlyScaffoldNotice is the deploy-log line, and the console notice, for an empty apps repo the
// runner cannot push to (#6641): it says the repo holds no manifests, why Alethia did not write them,
// and what to commit and where. It names services and paths only, never a token.
func readOnlyScaffoldNotice(provider, appsPath string, apps []manifests.App) string {
	names := make([]string, 0, len(apps))
	for _, a := range apps {
		names = append(names, a.Name)
	}
	where := "the repository root"
	if p := strings.TrimSpace(appsPath); p != "" && p != "." {
		where = p + "/"
	}
	return fmt.Sprintf("The apps repository has no Kubernetes manifests in %s, and Alethia cannot write them: "+
		"the linked %s account can read this repository but not push to it. "+
		"Commit a Deployment and a Service for each of %s in %s; ArgoCD deploys them from there.",
		where, providerDisplayName(provider), strings.Join(names, ", "), where)
}

// providerDisplayName is a git provider's name as the console's sentences spell it.
func providerDisplayName(provider string) string {
	switch provider {
	case git.ProviderGitLab:
		return "GitLab"
	case git.ProviderBitbucket:
		return "Bitbucket"
	case git.ProviderGitHub:
		return "GitHub"
	default:
		return provider
	}
}

// appNamespace is the namespace both the generated Deployments (via App.normalize's default) and
// their binding ExternalSecrets deploy into. They MUST match — a secretKeyRef reads a Secret in its
// own namespace — so this single constant keeps them aligned.
const appNamespace = "default"

// esCountSuffix renders the ExternalSecret count for the summary line (nothing when zero).
func esCountSuffix(n int) string {
	if n == 0 {
		return ""
	}
	return fmt.Sprintf(" + %d ExternalSecret(s)", n)
}

// jobCountSuffix renders the keyless bootstrap-Job count for the summary line (nothing when zero).
func jobCountSuffix(n int) string {
	if n == 0 {
		return ""
	}
	return fmt.Sprintf(" + %d keyless bootstrap Job(s)", n)
}

// writeBootstrapJobs renders the keyless least-priv DB bootstrap Job (#722 R5) for each keyless
// database bound by a service, writing the Job (and its admin ExternalSecret on AWS/GCP) into dir for
// ArgoCD to run as a PreSync hook. Deduped per (kind, name) so multiple services binding the same
// database share ONE Job. No-op when no service binds an iam_auth database. A Job that can't be
// rendered (a missing admin tofu output) is REPORTED to stdout AND returned as `skips`, never fatal —
// the app still deploys (its keyless binding fail-closes in lock-step), and the reason surfaces on the
// Deploy tab. The skip reasons carry no secret values (kind/name/output names only).
func writeBootstrapJobs(dir string, vc *types.ProjectConfig, mopts manifests.Options, stdout io.Writer) (skips []string, count int, err error) {
	seen := map[string]bool{}
	for _, s := range vc.Services {
		for _, b := range s.Bindings {
			if !manifests.KeylessDBTarget(b.Target, vc.Databases) {
				continue
			}
			key := string(b.Target.Kind) + "/" + b.Target.Name
			if seen[key] {
				continue // one bootstrap Job per keyless database, not per binding
			}
			seen[key] = true

			res, renderErr := manifests.RenderBootstrapJob(mopts, b.Target)
			if renderErr != nil {
				msg := fmt.Sprintf("keyless bootstrap Job for %s/%s: %v — app role not provisioned (fail-closed)", b.Target.Kind, b.Target.Name, renderErr)
				fmt.Fprintln(stdout, "Bootstrap Job skipped "+msg)
				skips = append(skips, msg)
				continue
			}
			if writeErr := os.WriteFile(filepath.Join(dir, res.Name+".yaml"), []byte(res.JobYAML), 0o644); writeErr != nil {
				return skips, count, writeErr
			}
			if res.AdminSecretYAML != "" {
				if writeErr := os.WriteFile(filepath.Join(dir, res.Name+"-admin-externalsecret.yaml"), []byte(res.AdminSecretYAML), 0o644); writeErr != nil {
					return skips, count, writeErr
				}
			}
			count++
		}
	}
	return skips, count, nil
}

// writeRegistryRefresher writes the standalone cross-account keyless registry pull-token refresher
// (PR B) into dir for ArgoCD to sync. Dark by default: only when ALETHIA_XACCT_REGISTRY_ENABLED=true
// AND the project selects a keyless registry (ecr-xacct/gar-xacct/acr-xacct) does anything render — so
// with the flag off the generated manifests are byte-identical. The KSA is annotated to the B4 tofu
// pull identity (per cloud). A missing pull-identity output is REPORTED + returned as a skip, never
// fatal (fail-closed: no refresher, so the private pull just can't authenticate — surfaced, not
// silent). Skip reasons carry no secret values (provider/output names only).
// ensureRegistryPullSecret is a seam: writeRegistryRefresher renders into a git clone AND touches
// the cluster, and its unit tests have neither a kubectl nor a cluster. Mirrors the
// `var executeCommand = utils.ExecuteCommand` seam in packages/core/k8s.
var ensureRegistryPullSecret = argocd.EnsureRegistryPullSecret

func writeRegistryRefresher(dir string, vc *types.ProjectConfig, outputs map[string]string, stdout io.Writer) (skips []string, err error) {
	if os.Getenv("ALETHIA_XACCT_REGISTRY_ENABLED") != "true" {
		return nil, nil
	}
	tgt, tErr := categories.DominantRegistryKeylessTarget(vc)
	if tErr != nil {
		msg := fmt.Sprintf("keyless registry: %v — pull refresher not rendered (fail-closed)", tErr)
		fmt.Fprintln(stdout, "Registry refresher skipped "+msg)
		return []string{msg}, nil
	}
	if tgt == nil {
		return nil, nil // no keyless registry selected
	}

	ref := manifests.RegistryRefresher{
		Provider:      tgt.Provider,
		Namespace:     appNamespace,
		SecretName:    tgt.SecretName(),
		RegistryHost:  tgt.RegistryHost,
		Region:        tgt.Region,
		RunnerImage:   selfimage.Ref(),
		SAAnnotations: map[string]string{},
		SALabels:      map[string]string{},
		PodLabels:     map[string]string{},
	}
	// Wire the KSA to the B4 tofu pull identity + carry the per-cloud mint inputs. A missing output =
	// the pull role wasn't provisioned (flag/selection mismatch) → fail closed.
	var missing string
	switch tgt.Provider {
	case "aws":
		arn := outputs["ecr_pull_irsa_arn"]
		if arn == "" {
			missing = "ecr_pull_irsa_arn"
			break
		}
		ref.SAAnnotations["eks.amazonaws.com/role-arn"] = arn
		ref.TargetRoleArn = tgt.TargetIdentityRef
	case "gcp":
		gsa := outputs["gar_pull_gsa_email"]
		if gsa == "" {
			missing = "gar_pull_gsa_email"
			break
		}
		ref.SAAnnotations["iam.gke.io/gcp-service-account"] = gsa
	case "azure":
		clientID := outputs["acr_pull_client_id"]
		if clientID == "" {
			missing = "acr_pull_client_id"
			break
		}
		ref.SAAnnotations["azure.workload.identity/client-id"] = clientID
		ref.SALabels["azure.workload.identity/use"] = "true"
		ref.PodLabels["azure.workload.identity/use"] = "true"
	default:
		missing = "provider"
	}
	if missing != "" {
		msg := fmt.Sprintf("keyless registry %s: missing tofu output %q — pull refresher not rendered (fail-closed)", tgt.Slug, missing)
		fmt.Fprintln(stdout, "Registry refresher skipped "+msg)
		return []string{msg}, nil
	}

	y, rErr := manifests.RenderRegistryRefresher(ref)
	if rErr != nil {
		msg := fmt.Sprintf("keyless registry %s: %v — pull refresher not rendered (fail-closed)", tgt.Slug, rErr)
		fmt.Fprintln(stdout, "Registry refresher skipped "+msg)
		return []string{msg}, nil
	}
	// Seed the pull Secret from the RUNNER, never from the manifest that is about to be committed.
	//
	// The Application that syncs this file (apps-shared since #10677, `apps` before) runs with
	// `automated: {prune: true, selfHeal: true}` and no
	// `ignoreDifferences`, so a Secret declared in git is a tracked resource whose desired state is
	// an empty docker config — and ArgoCD heals the credential the refresher mints straight back to
	// it (#2435). EnsureRegistryPullSecret writes it with the prune label but NO ArgoCD tracking
	// metadata, which is exactly why registry_secrets.go seeds the connector's secret the same way.
	//
	// Before the write, so the Secret exists by the time ArgoCD syncs the Deployment that patches it.
	if sErr := ensureRegistryPullSecret(
		tgt.SecretName(), appNamespace, manifests.EmptyDockerConfigJSON, stdout, io.Discard,
	); sErr != nil {
		msg := fmt.Sprintf("keyless registry %s: %v — pull secret not seeded (fail-closed)", tgt.Slug, sErr)
		fmt.Fprintln(stdout, "Registry refresher skipped "+msg)
		return []string{msg}, nil
	}
	if wErr := os.WriteFile(filepath.Join(dir, registryRefresherFile), []byte(y), 0o644); wErr != nil {
		return skips, wErr
	}
	fmt.Fprintf(stdout, "Rendered cross-account registry pull refresher (%s) for %s\n", tgt.Provider, tgt.SecretName())
	return nil, nil
}

// keylessHelmResult is the outcome of rendering the keyless OCI ECR Helm chart-repo refreshers (#1185).
type keylessHelmResult struct {
	Manifest          string   // the multi-doc YAML to apply post-apply (empty ⇒ nothing to apply)
	DesiredSecrets    []string // placeholder repo-cred Secret names (kept by PruneHelmRepoCredentials)
	DesiredRefreshers []string // refresher Deployment/Role/RoleBinding names (for PruneHelmRepoRefreshers)
	Skip              string   // fail-closed reason (missing pull identity / render error) — no manifest
	SkippedTargets    error    // partial: some connected ECR repos were misconfigured (non-fatal)
}

// renderKeylessHelmRefreshers decides + renders the keyless OCI ECR Helm chart-repo refreshers for a
// project (#1185): the shared KSA + per-repo placeholder Secret + name-scoped Role/RoleBinding +
// Deployment, which the caller applies post-apply into the argocd namespace. It does NOT gate on the
// feature flag (the caller does) and does NOT apply — pure, so it is unit-testable. Fail-closed: keyless
// targets present but an empty irsaRoleArn (or a render error) yields Skip set + no Manifest — a
// refresher is never rendered without its pull identity. A misconfigured connected repo is skipped with
// its error surfaced via SkippedTargets (non-fatal; mirrors categories.KeylessHelmRepoTargets).
func renderKeylessHelmRefreshers(vc *types.ProjectConfig, irsaRoleArn, runnerImage string) keylessHelmResult {
	targets, tErr := categories.KeylessHelmRepoTargets(vc)
	res := keylessHelmResult{SkippedTargets: tErr}
	if len(targets) == 0 {
		return res
	}
	if irsaRoleArn == "" {
		res.Skip = "keyless Helm ECR: missing tofu output \"helm_repo_pull_irsa_arn\" — refreshers not applied (fail-closed)"
		return res
	}
	refreshers := make([]manifests.HelmRepoRefresher, 0, len(targets))
	for _, t := range targets {
		refreshers = append(refreshers, manifests.HelmRepoRefresher{
			SecretName:    t.SecretName(),
			RepoURL:       t.RepoURL(),
			Region:        t.Region,
			TargetRoleArn: t.TargetRoleArn,
			Public:        t.Public,
		})
	}
	y, rErr := manifests.RenderHelmRepoRefreshers(refreshers, irsaRoleArn, runnerImage)
	if rErr != nil {
		res.Skip = fmt.Sprintf("keyless Helm ECR refresher not rendered (fail-closed): %v", rErr)
		return res
	}
	res.Manifest = y
	for _, r := range refreshers {
		res.DesiredSecrets = append(res.DesiredSecrets, r.SecretName)
		res.DesiredRefreshers = append(res.DesiredRefreshers, r.DeploymentName())
	}
	return res
}

// credentialRemoteOutputKey returns the tofu output NAME holding a target's master-credentials
// secret (the ExternalSecret RemoteKey source). A BYO-IaC target (Address != "") uses the customer
// module's declared output (manifests.ByoCredentialOutputKey — "" when the module exported none, so
// RenderExternalSecret reports it unsatisfiable); a first-class target uses the platform template
// key. This branches identically to resolveBindings' credential gate, so the secretKeyRef the
// workload reads and the ExternalSecret this lane writes stay in lock-step.
func credentialRemoteOutputKey(provider string, t types.ServiceBindingTarget) string {
	if t.Address != "" {
		return manifests.ByoCredentialOutputKey(t)
	}
	return manifests.CredentialSecretOutputKey(provider, string(t.Kind))
}

// secretStoreRefs maps each project secret NAME → the ESO store it is read through (its name + the
// remoteRef property the value lives under) for secret-kind bindings. Two kinds of store qualify:
//
//   - a pluggable SaaS store (categories.IsSaaSSecretStore — vault / doppler / generic), read
//     in-cluster with a seeded token;
//   - a CROSS-ACCOUNT keyless cloud secret manager (*-xacct), read by ESO across the account
//     boundary with the cluster's own workload identity.
//
// Native and excluded (infisical, 1Password) providers get no entry, so a binding to them is
// reported unsatisfiable (fail-closed) by BOTH binding lanes. Doppler secrets are flat (no
// property); Vault-KV-compatible stores read the value under "value".
func secretStoreRefs(vc *types.ProjectConfig, facts *argocd.InfraFacts) map[string]manifests.SecretStoreRef {
	if len(vc.Secrets) == 0 {
		return nil
	}
	// The cross-account store is applied by the RUNNER (argocd.EnsureExternalSecretsStore), not by an
	// Application, so a secret may be read through it only when THIS deploy's facts actually render
	// it. Four gates, all fail-closed:
	//
	//  0. facts == nil (a caller with no post-apply facts) → no cross-account entry at all.
	//  1. DEDICATED placement only. Every *-xacct store carries spec.conditions denying namespaces
	//     labelled alethia.io/placement=namespace (#1306), so a placed tenant must never be handed an
	//     ExternalSecret against a FOREIGN-account store. generateAppManifests only runs on the
	//     dedicated path today; this gate keeps that true if it is ever reused.
	//  2. facts.XacctSecretStore() must yield a NAME — the SAME gate the render template reads, so we
	//     can never point an ExternalSecret at a store that was not applied.
	//  3. the secret's OWN provider must equal facts.SecretsXacctSlug. The store is DOMINANT per
	//     project (categories.dominantProvider), so a secret selecting a DIFFERENT xacct slug has no
	//     store and must stay absent rather than silently read the dominant account.
	//
	// And never a native fallback: an unsatisfiable xacct secret gets NO entry, never
	// manifests.StoreNameFor(cloud), which would read the CLUSTER's own account instead of the
	// customer's target — a silent cross-account read of the wrong account.
	//
	// The slug must also be non-empty in its own right. Gate 3 compares s.Provider to it, and a NATIVE
	// secret carries Provider "" — so an empty SecretsXacctSlug would make every native secret match
	// and silently resolve to the CROSS-ACCOUNT store. Every *-xacct provider hardcodes its slug today,
	// so this is unreachable; it is asserted here because the failure it prevents is a silent read of
	// the customer's foreign account for a secret that never should have left the cluster's own.
	xacctStore := ""
	if facts != nil && facts.SecretsXacctSlug != "" && vc.PlacementMode != types.PlacementModeNamespace {
		xacctStore, _ = facts.XacctSecretStore()
	}
	// The SaaS store is dominant too, and for the same reason: categories.dominantProvider picks ONE
	// slug for the whole project and externalSecretsStoreTemplate renders exactly that one. Keying an
	// entry off each row's own provider therefore emitted `secretstore-doppler` for a doppler row in a
	// vault-dominant project — an ExternalSecret pointing at a ClusterSecretStore that was never
	// applied, and a pod blocked forever on a Secret nothing would create.
	//
	// facts.SecretsSaaS is the store the deploy actually rendered (categories.DominantSecretsSaaSStore,
	// already Validate-gated against the connector credential), so comparing against its name is the
	// same "gate on what shipped" rule the cross-account branch above follows. nil facts ⇒ nothing
	// rendered ⇒ no SaaS entry, deliberately: a nil-facts fallback would keep the bug alive on exactly
	// the path that has no way to check.
	saasStore := ""
	if facts != nil && facts.SecretsSaaS != nil {
		saasStore = facts.SecretsSaaS.StoreName
	}
	out := make(map[string]manifests.SecretStoreRef, len(vc.Secrets))
	for _, s := range vc.Secrets {
		switch {
		case categories.IsSaaSSecretStore(s.Provider) && saasStore == "secretstore-"+s.Provider:
			prop := "value"
			if s.Provider == "doppler" {
				prop = "" // Doppler is flat key→value — no sub-property
			}
			out[s.Name] = manifests.SecretStoreRef{
				StoreName:     saasStore,
				ValueProperty: prop,
			}
		case xacctStore != "" && s.Provider == facts.SecretsXacctSlug:
			// ValueProperty is "" on all four clouds: the whole remote value IS the secret (AWS
			// SecretString / GCP payload / Key Vault secret value / Alibaba KMS secret data), so the
			// remoteRef carries no `property` sub-selector.
			out[s.Name] = manifests.SecretStoreRef{StoreName: xacctStore}
		}
	}
	return out
}

// secretStoreSkipCause explains WHY a secret-kind binding had no readable store, honestly enough that
// an operator can act on it. Before cross-account stores existed there was one cause, so the message
// was a constant; a *-xacct secret can now be unresolvable for a completely different reason (its
// store's render gate was closed — the cluster's own external-secrets identity is missing, or the
// project selected a different dominant manager), and reporting "native/excluded provider" for that
// would send the operator to change a provider that is already correct.
// Names only — never a secret value, and never the cross-account target reference.
func secretStoreSkipCause(vc *types.ProjectConfig, secretName string) string {
	for _, s := range vc.Secrets {
		if s.Name != secretName {
			continue
		}
		if categories.IsKeylessSecretStore(s.Provider) {
			return fmt.Sprintf("the cross-account secret manager (%s) did not render a store for this deploy — check the cluster's external-secrets identity and that this is the project's selected manager", s.Provider)
		}
		break
	}
	return "the project secret has no readable pluggable store (native/excluded provider)"
}

// writeBindingExternalSecrets renders an ExternalSecret per service credential-facet binding and
// writes it into dir (alongside the app manifests) for ArgoCD to apply. It passes ServiceName:
// s.Name so the materialized Secret's name equals the renderer's per-service secretKeyRef target.
// Unsatisfiable facets (no store for the cloud, no provisioned secret, a facet the secret lacks)
// are reported to stdout AND returned as `skips`, never dropped silently. Returns those skip reasons
// + the count written. The skip reasons carry no secret values (facet/kind/provider names only).
func writeBindingExternalSecrets(dir string, vc *types.ProjectConfig, outputs map[string]string, secretStores map[string]manifests.SecretStoreRef, stdout io.Writer) (skips []string, count int, err error) {
	for _, s := range vc.Services {
		for _, b := range s.Bindings {
			// A secret-kind binding materializes a PROJECT SECRET from its pluggable SaaS store
			// (Vault/Doppler/generic), not a cloud master secret — route it to the SaaS renderer.
			// Fail-closed + lock-step with resolveBindings: skip when the secret has no readable store
			// (native/excluded provider is absent from secretStores) so no workload references a Secret
			// this lane won't create.
			if b.Target.Kind == types.ServiceBindingKindSecret {
				if len(manifests.CredentialFacetNames(b)) == 0 {
					continue // no `value` facet to materialize
				}
				ref := secretStores[b.Target.Name]
				if ref.StoreName == "" {
					reason := fmt.Sprintf("%s→secret/%s: %s — ExternalSecret not written", s.Name, b.Target.Name, secretStoreSkipCause(vc, b.Target.Name))
					fmt.Fprintf(stdout, "ExternalSecret skipped %s\n", reason)
					skips = append(skips, reason)
					continue
				}
				yaml, renderErr := manifests.RenderSecretBindingExternalSecret(manifests.SecretBindingExternalSecretParams{
					ServiceName: s.Name,
					Namespace:   appNamespace,
					Target:      b.Target,
					StoreName:   ref.StoreName,
					RemoteKey:   b.Target.Name, // the project secret's own name is its KV path / Doppler key
					Property:    ref.ValueProperty,
				})
				if renderErr != nil {
					return skips, count, fmt.Errorf("render secret ExternalSecret for %s→secret/%s: %w", s.Name, b.Target.Name, renderErr)
				}
				file := filepath.Join(dir, manifests.BindingSecretName(s.Name, b.Target)+"-externalsecret.yaml")
				if writeErr := os.WriteFile(file, []byte(yaml), 0o644); writeErr != nil {
					return skips, count, writeErr
				}
				count++
				continue
			}
			facets := manifests.CredentialFacetNames(b)
			if len(facets) == 0 {
				continue // endpoint/port-only binding needs no Secret
			}
			// Keyless DB bindings (#722) hold no password — the renderer wired an auth-proxy sidecar
			// instead of a secretKeyRef, so there is no Secret to materialize here. Skip in lock-step
			// with FromServices' keyless decision (same KeylessDBTarget predicate) so the two lanes
			// never disagree about which bindings are keyless.
			if manifests.KeylessDBTarget(b.Target, vc.Databases) {
				continue
			}
			yaml, skipped, renderErr := manifests.RenderExternalSecret(manifests.ExternalSecretParams{
				ServiceName: s.Name,
				Namespace:   appNamespace,
				Target:      b.Target,
				Provider:    string(vc.Provider),
				RemoteKey:   outputs[credentialRemoteOutputKey(string(vc.Provider), b.Target)],
				Facets:      facets,
				// Composed from the same table resolveBindings reads, so the connection_string key
				// exists exactly when the workload references it (#10683).
				ConnectionTemplate: manifests.ConnectionStringTemplate(string(vc.Provider), b.Target, outputs, vc.Databases),
			})
			if renderErr != nil {
				return skips, count, fmt.Errorf("render ExternalSecret for %s→%s/%s: %w", s.Name, b.Target.Kind, b.Target.Name, renderErr)
			}
			for _, reason := range skipped {
				fmt.Fprintf(stdout, "ExternalSecret skipped %s\n", reason)
			}
			skips = append(skips, skipped...)
			if yaml == "" {
				continue
			}
			file := filepath.Join(dir, manifests.BindingSecretName(s.Name, b.Target)+"-externalsecret.yaml")
			if writeErr := os.WriteFile(file, []byte(yaml), 0o644); writeErr != nil {
				return skips, count, writeErr
			}
			count++
		}
	}
	return skips, count, nil
}

// AppsRepoHasManifests reports whether a checked-out apps repo at dir would be treated as
// bring-your-own — i.e. whether generateAppManifests would leave it untouched and render NOTHING
// (no app workloads, no keyless sidecar or bootstrap Job, no keyless decision record). Exported so
// the e2e keyless scenario can refuse a repo that would make its proof unreachable BEFORE it buys a
// cluster, by asking the product's own predicate rather than a copy of it.
func AppsRepoHasManifests(dir string) bool {
	state, _, _ := classifyAppsDir(dir, nil)
	return state == repoByo
}

// hasManifests reports whether the repo root already holds any Kubernetes YAML — the
// guard that keeps generation from overwriting a bring-your-own manifests repo.
func hasManifests(dir string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return true // be conservative: unknown state → don't write
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		n := strings.ToLower(e.Name())
		if strings.HasSuffix(n, ".yaml") || strings.HasSuffix(n, ".yml") {
			return true
		}
	}
	return false
}

// liveCellKeylessFailures names the keyless bindings that failed closed on a cell we claim to
// support, formatted for the deploy error. Returns nothing for an excluded or pending cell — that
// refusal is a product boundary, already surfaced as a warning and on the Deploy tab.
//
// A decision with an EMPTY cell state is treated as a failure too. That state means the provider ×
// engine pair is not in the table at all, which is the fail-closed table's own "unknown" — and an
// unknown must not be quieter than a known-supported one. Reading it as "not live, so only a
// warning" is precisely the fail-open direction this whole gate exists to prevent.
func liveCellKeylessFailures(decisions []manifests.KeylessBindingDecision) []string {
	var failed []string
	for _, d := range decisions {
		if d.Status != manifests.KeylessBindingFailedClosed {
			continue
		}
		if d.CellState == manifests.KeylessCellExcluded || d.CellState == manifests.KeylessCellPending {
			continue
		}
		failed = append(failed, fmt.Sprintf("%s→%s/%s (%s): %s",
			d.Service, d.TargetKind, d.TargetName, d.Engine, d.Reason))
	}
	return failed
}

// appsRefreshCommand asks ArgoCD to re-read the apps repo for the `apps` Application now.
const appsRefreshCommand = "kubectl annotate --overwrite applications.argoproj.io/apps -n argocd argocd.argoproj.io/refresh=normal"

// requestAppsRefresh tells ArgoCD to re-read the apps repo straight after the manifest scaffold.
//
// The `apps` Application is created (installArgoCD) BEFORE generateAppManifests pushes into its
// repo, so ArgoCD's first compare saw the repo without the scaffold. Left alone it picks the push up
// on its next git poll (~3 min by default), and until then the Application reads Healthy+Synced while
// managing nothing — what a customer saw on a first deploy, and what failed the keyless e2e twice
// (runs 43592824666, 43722379866: "apps manages ZERO resources"). A refresh closes that window.
//
// Best-effort: the poll still converges if this fails, so a failure is a warning, never a deploy
// error. Runs through the executeCommand seam so unit tests never touch a real cluster.
//
// Since #10677 the services live in per-service Applications generated by an ApplicationSet whose
// git generator polls every 3 minutes too, so the ApplicationSet and those Applications are asked
// to re-read as well (argocd.RequestOwnedAppsRefresh; failures there are warnings on stderr).
func requestAppsRefresh(stdout, stderr io.Writer) {
	defer argocd.RequestOwnedAppsRefresh(context.Background(), stderr)
	if err := executeCommand(appsRefreshCommand, ".", nil, io.Discard, stderr); err != nil {
		fmt.Fprintf(stderr, "Warning: could not ask ArgoCD to re-read the apps repo (it picks the push up on its next poll): %v\n", err)
		return
	}
	fmt.Fprintln(stdout, "Asked ArgoCD to re-read the apps repo.")
}

// albIngressGroup is the aws-load-balancer-controller IngressGroup an environment's public services
// share, so they sit behind ONE ALB: "alethia-" + the first 12 hex of sha256(environment id). Keyed
// on the id rather than a name, so a renamed environment keeps its ALB and two environments never
// join each other's. An empty id (a snapshot from before environments carried one) yields no group,
// and each Ingress keeps its own ALB as before.
func albIngressGroup(environmentID string) string {
	if environmentID == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(environmentID))
	return "alethia-" + hex.EncodeToString(sum[:])[:12]
}

// readAppIngresses lists the app namespace's Ingresses as kubectl JSON. A seam, so a test can stand in
// for the cluster.
var readAppIngresses = func() (string, error) {
	return utils.ExecuteCommandWithOutput(fmt.Sprintf("kubectl get ingress -n %s -o json", appNamespace), ".", nil)
}

// liveLegacyIngresses returns the app Ingresses the cluster serves in the pre-#10685 shape, or
// unread = true when the cluster could not be read — in which case the renderer keeps that shape for
// every service the design has not switched explicitly, so an unread cluster never moves a hostname.
// Only AWS, Azure and Hetzner changed shape; every other cloud reads nothing.
func liveLegacyIngresses(provider string, stderr io.Writer) (map[string]bool, bool) {
	if !manifests.IngressShapeChanged(provider) {
		return nil, false
	}
	raw, err := readAppIngresses()
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not read the app Ingresses (%v) — every existing hostname keeps its current load balancer on this deploy.\n", err)
		return nil, true
	}
	names, err := manifests.LegacyIngressNames([]byte(raw), provider)
	if err != nil {
		fmt.Fprintf(stderr, "Warning: %v — every existing hostname keeps its current load balancer on this deploy.\n", err)
		return nil, true
	}
	return names, false
}
