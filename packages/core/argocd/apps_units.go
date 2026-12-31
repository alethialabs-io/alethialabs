// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Moving a project's services out of the single `apps` Application and into one Application each
// (#10677) without Argo CD deleting what is running.
//
// The hazard is concrete. The `apps` Application syncs with `automated: {prune: true}`, and "by
// setting the prune option to true in the automated sync policy" Argo CD deletes a resource once it
// is no longer defined in git (user guide, Automated Sync Policy, "Automatic Pruning"). Moving a
// service's file out of the root therefore reads, to `apps`, as "this Deployment was deleted" — and
// whether `apps` prunes it before the new `svc-<service>` Application adopts it is a race between two
// reconcile loops. Lose it and the service is down until the new Application recreates it.
//
// The order below makes every intermediate state safe, and each guard is a documented Argo CD rule:
//
//  1. HOLD — patch `apps` to `automated.prune: false`. With prune off, automated sync "will not
//     delete resources when Argo CD detects the resource is no longer defined in Git" (same page).
//  2. PIN — annotate each live object `argocd.argoproj.io/sync-options: Prune=false`, which "will
//     always override a Prune sync policy defined in the Application" (user guide, Sync Options,
//     "No Prune Resources"). This is what still protects an object if the hold is lifted early — the
//     next deploy re-applies user-apps.yaml, which turns prune back on. A label marks the pin as ours
//     so it is only ever removed by us.
//  3. PUSH — commit the move. Only now does git stop declaring the objects at the root.
//  4. REFRESH — ask `apps` and the ApplicationSet to re-read git now instead of on their 3-minute
//     poll (operator manual, ApplicationSet Git generator, "Git polling interval"; the
//     `argocd.argoproj.io/application-set-refresh` annotation).
//  5. AWAIT ADOPTION — wait until each object's tracking id names its new Application. "If the
//     tracking annotation does not reference the resource it is applied to, the resource will
//     neither affect the application's sync status nor be marked for pruning" (user guide, Resource
//     Tracking) — so from this point `apps` can never prune it, pin or no pin.
//  6. UNPIN — remove the pin from each ADOPTED object, so its new Application can prune it normally
//     later (a removed Ingress, say).
//  7. RELEASE — restore `apps` to `prune: true`, and only when every object was adopted.
//
// Interrupted anywhere, nothing is deleted: before PUSH git still declares everything at the root;
// after it, every object is pinned until adopted. An object that is not adopted in time stays pinned
// and is recorded, and the next deploy finishes the job (SweepAdoptedPins).
//
// The `apps` Application carries no resources finalizer, so even deleting it would not cascade ("To
// perform a non-cascade delete, make sure the finalizer is unset and then delete the app", user
// guide, App Deletion). This migration never deletes it: it keeps syncing the customer's root files.

// Annotation and label names the migration reads and writes.
const (
	// trackingIDAnnotation is Argo CD's annotation resource tracking id
	// ("<app>:<group>/<kind>:<namespace>/<name>"), the default tracking method in Argo CD 3.
	trackingIDAnnotation = "argocd.argoproj.io/tracking-id"
	// instanceLabel is the label tracking method's marker, read when a cluster still tracks by label.
	instanceLabel = "app.kubernetes.io/instance"
	// syncOptionsAnnotation is where the per-resource Prune=false option lives.
	syncOptionsAnnotation = "argocd.argoproj.io/sync-options"
	// pinValue is the exact sync-options value a pin writes; unpinning removes only this value.
	pinValue = "Prune=false"
	// MigrationPinLabel marks an object Alethia pinned during the move, so a sweep can find it and
	// so a sync-options annotation a person wrote is never removed by mistake.
	MigrationPinLabel = "alethia.io/apps-migration-pin"
	// hookAnnotation marks an Argo CD hook. Hooks are created and deleted by the sync itself, are
	// never pruned, and are not adopted like ordinary objects, so the migration leaves them alone.
	hookAnnotation = "argocd.argoproj.io/hook"
)

// ResourceRef is one Kubernetes object a pre-split root file declared, and the Application that
// owns it after the split. TargetApp "" means no Application will own it any more (its service is
// gone): it is pinned and left running, never deleted, and never waited for.
type ResourceRef struct {
	Group     string `json:"group,omitempty"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	TargetApp string `json:"target_app,omitempty"`
}

// String renders the ref as <Kind>.<group>/<namespace>/<name> for logs and warnings.
func (r ResourceRef) String() string {
	return r.kubectlType() + "/" + r.Namespace + "/" + r.Name
}

// kubectlType is the TYPE argument kubectl resolves through discovery: the lowercased kind, then
// ".<group>" when the object is not in the core group (deployment.apps, externalsecret.external-secrets.io).
func (r ResourceRef) kubectlType() string {
	k := strings.ToLower(r.Kind)
	if r.Group == "" {
		return k
	}
	return k + "." + r.Group
}

// The grammars a ref must match before any of it reaches a kubectl argument. Refs are parsed from
// files in the customer's repository, which a person can edit, so they are untrusted. kubectl runs
// without a shell (exec, argv), so this is not shell-injection defence; it keeps a crafted name from
// becoming a flag ("--kubeconfig=…") or a selector, and refuses anything Kubernetes itself would.
var (
	dnsSubdomainRe = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)
	dnsLabelRe     = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	kindRe         = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,62}$`)
	appNameRe      = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)
)

// Validate refuses a ref whose kind, group, namespace, name or target Application could not be a
// real Kubernetes identifier.
func (r ResourceRef) Validate() error {
	switch {
	case !kindRe.MatchString(r.Kind):
		return fmt.Errorf("resource kind %q is not a valid Kubernetes kind", r.Kind)
	case r.Group != "" && !dnsSubdomainRe.MatchString(r.Group):
		return fmt.Errorf("API group %q of %s is not a valid DNS subdomain", r.Group, r.Kind)
	case !dnsLabelRe.MatchString(r.Namespace):
		return fmt.Errorf("namespace %q of %s is not a valid DNS label", r.Namespace, r.Kind)
	case !dnsSubdomainRe.MatchString(r.Name):
		return fmt.Errorf("name %q of %s is not a valid Kubernetes object name", r.Name, r.Kind)
	case r.TargetApp != "" && !appNameRe.MatchString(r.TargetApp):
		return fmt.Errorf("Application name %q is not valid", r.TargetApp)
	}
	return nil
}

// IsHookDocument reports whether an object's annotations make it an Argo CD hook, which the
// migration does not pin or wait for.
func IsHookDocument(annotations map[string]string) bool {
	_, ok := annotations[hookAnnotation]
	return ok
}

// MigrationStepKind names one step of the move, in the order PlanAppsMigration emits them.
type MigrationStepKind string

// The steps, in order. The package comment above says why each comes where it does.
const (
	StepHoldAppsPrune    MigrationStepKind = "hold-apps-prune"
	StepPin              MigrationStepKind = "pin"
	StepPush             MigrationStepKind = "push"
	StepRefresh          MigrationStepKind = "refresh"
	StepAwaitAdoption    MigrationStepKind = "await-adoption"
	StepUnpin            MigrationStepKind = "unpin"
	StepReleaseAppsPrune MigrationStepKind = "release-apps-prune"
)

// MigrationStep is one step; Resource is set for the per-object steps (pin, unpin).
type MigrationStep struct {
	Kind     MigrationStepKind
	Resource *ResourceRef
}

// PlanAppsMigration validates refs and returns the ordered steps that move them. It is pure: the
// order is the safety argument, so it is computed here and tested on its own, and RunAppsMigration
// only executes it. Orphans (TargetApp "") are pinned and never unpinned.
func PlanAppsMigration(refs []ResourceRef) ([]MigrationStep, error) {
	sorted := make([]ResourceRef, len(refs))
	copy(sorted, refs)
	for _, r := range sorted {
		if err := r.Validate(); err != nil {
			return nil, err
		}
	}
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].String() < sorted[j].String() })

	steps := []MigrationStep{{Kind: StepHoldAppsPrune}}
	for i := range sorted {
		steps = append(steps, MigrationStep{Kind: StepPin, Resource: &sorted[i]})
	}
	steps = append(steps, MigrationStep{Kind: StepPush}, MigrationStep{Kind: StepRefresh}, MigrationStep{Kind: StepAwaitAdoption})
	for i := range sorted {
		if sorted[i].TargetApp != "" {
			steps = append(steps, MigrationStep{Kind: StepUnpin, Resource: &sorted[i]})
		}
	}
	return append(steps, MigrationStep{Kind: StepReleaseAppsPrune}), nil
}

// Kubectl runs kubectl with argv (no shell) and returns stdout. The seam tests replace.
type Kubectl func(ctx context.Context, args ...string) (string, error)

// kubectlRun is the real Kubectl: exec, not `bash -c`, so no argument is ever re-parsed.
var kubectlRun Kubectl = func(ctx context.Context, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "kubectl", args...)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("kubectl %s: %w: %s", strings.Join(args[:min(len(args), 3)], " "), err, strings.TrimSpace(stderr.String()))
	}
	return string(out), nil
}

// SetKubectlForTest swaps the kubectl seam and returns a restore func.
func SetKubectlForTest(k Kubectl) (restore func()) {
	prev := kubectlRun
	kubectlRun = k
	return func() { kubectlRun = prev }
}

// MigrationOptions bound the adoption wait.
type MigrationOptions struct {
	// Timeout is how long to wait for the new Applications to adopt every object. 0 → 5 minutes,
	// which covers the ApplicationSet's 3-minute git poll if the refresh annotation is not honoured.
	Timeout time.Duration
	// Poll is the interval between adoption reads. 0 → 10 seconds.
	Poll time.Duration
	// Sleep is the wait between polls; nil → a context-aware time.After. Tests make it instant.
	Sleep func(ctx context.Context, d time.Duration) error
}

// MigrationResult is what the move achieved.
type MigrationResult struct {
	// Steps is every step that ran, in order (what the tests assert against).
	Steps []MigrationStepKind
	// Pushed is true once the repository change was pushed.
	Pushed bool
	// Pending are the objects still pinned and not yet adopted when the wait ended; the caller
	// records them so the next deploy can finish (SweepAdoptedPins).
	Pending []ResourceRef
	// Orphans are the objects no Application owns any more; pinned and left running.
	Orphans []ResourceRef
}

// errNotFound marks a kubectl read of an object that does not exist.
var errNotFound = errors.New("not found")

// isNotFound reports whether kubectl's error text says the object does not exist.
func isNotFound(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errNotFound) {
		return true
	}
	s := err.Error()
	// "doesn't have a resource type": the kind's CRD is not installed, so no such object can exist.
	return strings.Contains(s, "NotFound") || strings.Contains(s, "not found") ||
		strings.Contains(s, "doesn't have a resource type")
}

// RunAppsMigration executes PlanAppsMigration's steps. push commits and pushes the move; it runs
// exactly once, after every pin. Any failure BEFORE push undoes the hold and the pins it placed and
// returns the error, so the repository is never changed with an unprotected object. After push it
// never returns an error for the wait: an object not adopted in time is reported in Pending.
func RunAppsMigration(ctx context.Context, refs []ResourceRef, push func() error, opts MigrationOptions, stdout io.Writer) (MigrationResult, error) {
	var res MigrationResult
	steps, err := PlanAppsMigration(refs)
	if err != nil {
		return res, err
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 5 * time.Minute
	}
	if opts.Poll <= 0 {
		opts.Poll = 10 * time.Second
	}
	if opts.Sleep == nil {
		opts.Sleep = func(ctx context.Context, d time.Duration) error {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(d):
				return nil
			}
		}
	}

	var pinned []ResourceRef
	abort := func(cause error) (MigrationResult, error) {
		for _, p := range pinned {
			_ = unpin(ctx, p)
		}
		_ = setAppsPrune(ctx, true)
		return res, cause
	}
	adopted := map[string]bool{}
	for _, st := range steps {
		res.Steps = append(res.Steps, st.Kind)
		switch st.Kind {
		case StepHoldAppsPrune:
			if err := setAppsPrune(ctx, false); err != nil {
				return abort(fmt.Errorf("hold pruning on the %s Application: %w", UserAppsApplicationName, err))
			}
		case StepPin:
			r := *st.Resource
			if err := pin(ctx, r); err != nil {
				if isNotFound(err) {
					continue // nothing running to protect
				}
				return abort(fmt.Errorf("pin %s: %w", r, err))
			}
			pinned = append(pinned, r)
			if r.TargetApp == "" {
				res.Orphans = append(res.Orphans, r)
			}
		case StepPush:
			if err := push(); err != nil {
				return abort(fmt.Errorf("push the move: %w", err))
			}
			res.Pushed = true
		case StepRefresh:
			RequestOwnedAppsRefresh(ctx, stdout)
		case StepAwaitAdoption:
			waitFor := make([]ResourceRef, 0, len(pinned))
			for _, p := range pinned {
				if p.TargetApp != "" {
					waitFor = append(waitFor, p)
				}
			}
			for _, r := range awaitAdoption(ctx, waitFor, opts) {
				adopted[r.String()] = true
			}
			for _, p := range waitFor {
				if !adopted[p.String()] {
					res.Pending = append(res.Pending, p)
				}
			}
		case StepUnpin:
			r := *st.Resource
			if !adopted[r.String()] {
				continue
			}
			if err := unpin(ctx, r); err != nil && !isNotFound(err) {
				fmt.Fprintf(stdout, "Could not remove the migration pin from %s (it stays protected; the next deploy retries): %v\n", r, err)
				res.Pending = append(res.Pending, r)
			}
		case StepReleaseAppsPrune:
			if len(res.Pending) > 0 {
				fmt.Fprintf(stdout, "Left pruning off on the %s Application: %d object(s) are not yet adopted by their own Application.\n", UserAppsApplicationName, len(res.Pending))
				continue
			}
			if err := setAppsPrune(ctx, true); err != nil {
				fmt.Fprintf(stdout, "Could not turn pruning back on for the %s Application (the next deploy restores it): %v\n", UserAppsApplicationName, err)
			}
		}
	}
	return res, nil
}

// setAppsPrune patches the root `apps` Application's automated prune flag.
func setAppsPrune(ctx context.Context, prune bool) error {
	patch := fmt.Sprintf(`{"spec":{"syncPolicy":{"automated":{"prune":%t}}}}`, prune)
	_, err := kubectlRun(ctx, "patch", "applications.argoproj.io", UserAppsApplicationName, "-n", "argocd", "--type", "merge", "-p", patch)
	return err
}

// pin writes the Prune=false option and the pin label onto one live object.
func pin(ctx context.Context, r ResourceRef) error {
	if _, err := kubectlRun(ctx, "annotate", "--overwrite", r.kubectlType(), r.Name, "-n", r.Namespace, syncOptionsAnnotation+"="+pinValue); err != nil {
		return err
	}
	_, err := kubectlRun(ctx, "label", "--overwrite", r.kubectlType(), r.Name, "-n", r.Namespace, MigrationPinLabel+"=true")
	return err
}

// unpin removes a pin this migration placed. It reads the object first and removes the
// sync-options annotation only when it still holds exactly the pin's value, so an option a person
// set since is never stripped.
func unpin(ctx context.Context, r ResourceRef) error {
	obj, err := readObject(ctx, r)
	if err != nil {
		return err
	}
	if obj.Metadata.Labels[MigrationPinLabel] != "true" {
		return nil
	}
	if obj.Metadata.Annotations[syncOptionsAnnotation] == pinValue {
		if _, err := kubectlRun(ctx, "annotate", r.kubectlType(), r.Name, "-n", r.Namespace, syncOptionsAnnotation+"-"); err != nil {
			return err
		}
	}
	_, err = kubectlRun(ctx, "label", r.kubectlType(), r.Name, "-n", r.Namespace, MigrationPinLabel+"-")
	return err
}

// objectMeta is the slice of an object's JSON the migration reads.
type objectMeta struct {
	Metadata struct {
		Name        string            `json:"name"`
		Namespace   string            `json:"namespace"`
		Labels      map[string]string `json:"labels"`
		Annotations map[string]string `json:"annotations"`
	} `json:"metadata"`
}

// readObject reads one live object's metadata.
func readObject(ctx context.Context, r ResourceRef) (objectMeta, error) {
	var obj objectMeta
	raw, err := kubectlRun(ctx, "get", r.kubectlType(), r.Name, "-n", r.Namespace, "-o", "json")
	if err != nil {
		return obj, err
	}
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return obj, fmt.Errorf("parse %s: %w", r, err)
	}
	return obj, nil
}

// OwningApp is the Application that currently tracks an object: the app half of the tracking-id
// annotation, or the instance label when the cluster tracks by label. "" when neither is set.
func OwningApp(annotations, labels map[string]string) string {
	if id := annotations[trackingIDAnnotation]; id != "" {
		app, _, _ := strings.Cut(id, ":")
		// A namespaced Application's id is "<namespace>_<app>"; the apps live in argocd.
		if _, name, ok := strings.Cut(app, "_"); ok {
			return name
		}
		return app
	}
	return labels[instanceLabel]
}

// awaitAdoption polls until every ref is tracked by its TargetApp or the timeout passes, and returns
// the adopted ones. An object that no longer exists counts as adopted: there is nothing left to
// protect, and waiting on it would only hold pruning off for nothing.
func awaitAdoption(ctx context.Context, refs []ResourceRef, opts MigrationOptions) []ResourceRef {
	adopted := map[string]ResourceRef{}
	deadline := time.Now().Add(opts.Timeout)
	for {
		for _, r := range refs {
			if _, done := adopted[r.String()]; done {
				continue
			}
			obj, err := readObject(ctx, r)
			if isNotFound(err) || (err == nil && OwningApp(obj.Metadata.Annotations, obj.Metadata.Labels) == r.TargetApp) {
				adopted[r.String()] = r
			}
		}
		if len(adopted) == len(refs) || !time.Now().Before(deadline) {
			break
		}
		if opts.Sleep(ctx, opts.Poll) != nil {
			break
		}
	}
	out := make([]ResourceRef, 0, len(adopted))
	for _, r := range refs {
		if _, ok := adopted[r.String()]; ok {
			out = append(out, r)
		}
	}
	return out
}

// SweepAdoptedPins finishes a move an earlier deploy left pending: each ref now tracked by its
// TargetApp (or gone) is unpinned, and the rest are returned still pending. When none remain, pruning
// is turned back on for `apps`. Best-effort: a kubectl failure keeps the ref pending, never unpins it.
func SweepAdoptedPins(ctx context.Context, pending []ResourceRef, stdout io.Writer) []ResourceRef {
	var still []ResourceRef
	for _, r := range pending {
		if r.Validate() != nil || r.TargetApp == "" {
			continue // never a valid pending entry; not acted on
		}
		obj, err := readObject(ctx, r)
		switch {
		case isNotFound(err):
			continue
		case err != nil:
			still = append(still, r)
			continue
		case OwningApp(obj.Metadata.Annotations, obj.Metadata.Labels) != r.TargetApp:
			still = append(still, r)
			continue
		}
		if err := unpin(ctx, r); err != nil && !isNotFound(err) {
			still = append(still, r)
		}
	}
	if len(still) == 0 && len(pending) > 0 {
		if err := setAppsPrune(ctx, true); err != nil {
			fmt.Fprintf(stdout, "Could not turn pruning back on for the %s Application: %v\n", UserAppsApplicationName, err)
		}
	}
	return still
}

// RequestOwnedAppsRefresh asks Argo CD to re-read the apps repository now: the root `apps`
// Application and the per-service ApplicationSet. Best-effort; both converge on their own poll.
func RequestOwnedAppsRefresh(ctx context.Context, stdout io.Writer) {
	if _, err := kubectlRun(ctx, "annotate", "--overwrite", "applicationsets.argoproj.io", ServicesAppSetName, "-n", "argocd", "argocd.argoproj.io/application-set-refresh=true"); err != nil {
		fmt.Fprintf(stdout, "Could not ask the %s ApplicationSet to re-read the apps repo (it picks the change up on its next poll): %v\n", ServicesAppSetName, err)
	}
	if _, err := kubectlRun(ctx, "annotate", "--overwrite", "applications.argoproj.io", "-n", "argocd", "-l", AppsUnitLabel, "argocd.argoproj.io/refresh=normal"); err != nil {
		fmt.Fprintf(stdout, "Could not ask the per-service Applications to re-read the apps repo: %v\n", err)
	}
}

// ReadOwnedAppsStatus reads every Application generated for the owned tree (label AppsUnitLabel)
// and returns their combined health/sync and per-workload health, keyed like ReadAppsStatus.
// Best-effort: a failed read returns ok=false and the caller keeps the root Application's view.
func ReadOwnedAppsStatus(stderr io.Writer) (agg AddOnHealth, services map[string]ServiceHealth, ok bool) {
	raw, err := kubectlRun(context.Background(), "get", "applications.argoproj.io", "-n", "argocd", "-l", AppsUnitLabel, "-o", "json")
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not read the per-service Applications: %v\n", err)
		return AddOnHealth{Health: "Unknown", Sync: "Unknown"}, nil, false
	}
	agg, services, err = parseOwnedAppsList([]byte(raw))
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not parse the per-service Applications: %v\n", err)
		return AddOnHealth{Health: "Unknown", Sync: "Unknown"}, nil, false
	}
	return agg, services, true
}

// parseOwnedAppsList folds an ApplicationList into one aggregate and one workload map. Pure.
func parseOwnedAppsList(raw []byte) (AddOnHealth, map[string]ServiceHealth, error) {
	var list struct {
		Items []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		return AddOnHealth{}, nil, err
	}
	agg := AddOnHealth{Health: "Healthy", Sync: "Synced"}
	services := map[string]ServiceHealth{}
	for _, item := range list.Items {
		a, _, svc, err := parseAppsStatus(item)
		if err != nil {
			return AddOnHealth{}, nil, err
		}
		agg = MergeAppHealth(agg, a)
		for k, v := range svc {
			services[k] = v
		}
	}
	return agg, services, nil
}

// healthRank orders Argo CD health states worst-first, so a combined status never reads better than
// its worst member.
var healthRank = map[string]int{"Healthy": 0, "Suspended": 1, "Progressing": 2, "Unknown": 3, "Missing": 4, "Degraded": 5}

// syncRank orders sync states worst-first.
var syncRank = map[string]int{"Synced": 0, "Unknown": 1, "OutOfSync": 2}

// MergeAppHealth combines two aggregate statuses, keeping the worse health and the worse sync.
// An unrecognised state ranks as Unknown.
func MergeAppHealth(a, b AddOnHealth) AddOnHealth {
	rank := func(m map[string]int, s string) int {
		if r, ok := m[s]; ok {
			return r
		}
		return m["Unknown"]
	}
	out := a
	if rank(healthRank, b.Health) > rank(healthRank, a.Health) {
		out.Health = b.Health
	}
	if rank(syncRank, b.Sync) > rank(syncRank, a.Sync) {
		out.Sync = b.Sync
	}
	return out
}
