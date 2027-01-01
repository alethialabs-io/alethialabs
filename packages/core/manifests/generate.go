// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package manifests generates minimal, opinionated Kubernetes manifests (Deployment +
// Service + optional Ingress) for the project's first-class services (vc.Services — the
// W1 canvas model), so ArgoCD has something to deploy without the customer hand-writing
// YAML. It is the "generate" half of the apps story; the "bring-your-own" half simply
// points ArgoCD at the customer's repo.
//
// The container image is REAL (W2): a service renders with its ResolvedImage — the digest
// URI the BUILD job pushed — or its prebuilt Source.Image. There is deliberately no
// ":latest" fallback anymore (verify/k8s.go IMAGE-001 fails mutable/untagged images); a
// repo-sourced service that has not been built yet is skipped and reported, never
// rendered with a fabricated tag.
//
// Generation is pure + deterministic (a fixed App list → the same YAML) so it is
// golden-testable. Committing the output to the GitOps repo is the caller's job.
package manifests

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// GenerateManifests renders every app to a `<name>.yaml` file map (filename → YAML). Apps are
// rendered in name order, so the SET of filenames a project produces does not depend on the order
// the caller happened to list its services in — without the sort, probing for an unclaimed name
// hands the same apps a different filename set per input order.
//
// What the sort does NOT settle: two apps whose names normalize to the SAME label tie under it and
// keep their relative input order, so which of those two claims the bare `<name>.yaml` and which
// takes the suffix is still input-order dependent. The set of files is stable; the assignment
// within a tie is not. Both manifests are written either way — that is the #2054 fix — but a
// caller that needs a stable file-to-workload mapping across reorderings must give the renderer a
// stable order itself.
//
// Duplicate names are suffixed to keep files unique. Duplicates are not exotic: normalize() puts
// every name through dns1123, which collapses distinct service names onto one label ("api" and
// "API" both become "api"). The suffixed candidate is therefore checked against the filenames
// already claimed instead of being trusted: a bare `-<n>` suffix would otherwise land on the file
// an app genuinely named "<name>-<n>" writes, and the map write would drop one workload's manifest
// silently — WriteManifests would commit the truncated set and the service would never deploy,
// with nothing in the skipped/warning list to say so (#2054).
//
// What that buys is distinct FILES, not distinct Kubernetes objects. Two apps that normalize to
// the same label still render the same metadata.name for their Deployment and Service, so ArgoCD
// applies both files to one object and the loser is dropped at sync time instead of at write time.
// Catching that means rejecting or reporting the collision UPSTREAM of here, where FromServices
// can put it in `skipped` — tracked as #2234, deliberately not done in this function.
func GenerateManifests(apps []App) (map[string]string, error) {
	out := map[string]string{}

	ordered := make([]App, 0, len(apps))
	for _, app := range apps {
		ordered = append(ordered, app.normalize())
	}
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].Name < ordered[j].Name })

	for _, a := range ordered {
		yaml, err := RenderApp(a)
		if err != nil {
			return nil, err
		}
		file := a.Name + ".yaml"
		for n := 2; ; n++ {
			if _, claimed := out[file]; !claimed {
				break
			}
			file = fmt.Sprintf("%s-%d.yaml", a.Name, n)
		}
		out[file] = yaml
	}
	return out, nil
}

// Options control how services map to Apps.
type Options struct {
	// Namespace all apps deploy into.
	Namespace string
	// ServiceAccount to bind (e.g. a workload-identity KSA); optional.
	ServiceAccount string
	// Base domain. Each effectively public service (EffectivelyPublic) gets an Ingress at
	// "<hostname or name>.<domain>"; with no domain no service has a hostname.
	Domain string
	// IngressGroup is the aws-load-balancer-controller IngressGroup every public service of the
	// environment joins, so they share one ALB (set by the provisioner from the environment id).
	// Empty → no group: each Ingress gets its own ALB, as before the group existed. AWS only.
	IngressGroup string
	// LegacyIngresses names the app Ingresses already on the cluster in the shape the renderer gave
	// them before #10685 (LegacyIngressNames). A service the design has not switched explicitly — no
	// `public` and no `hostname` in the snapshot — keeps exactly that shape, so a hostname that
	// answers today is not moved to another load balancer or controller by an upgrade. Nil → none.
	LegacyIngresses map[string]bool
	// LegacyIngressesUnread is set when the cluster's Ingresses could not be read. Every service the
	// design has not switched explicitly then keeps the pre-#10685 shape: an unread cluster never
	// causes a move.
	LegacyIngressesUnread bool
	// Outputs are the provision's tofu outputs (endpoint values etc.), used to resolve a W3
	// binding's non-secret facets into concrete env values. Nil/empty is fine — a service with
	// no bindings needs none. The per-cloud endpoint output keys are selected by Provider.
	Outputs map[string]string
	// EnvironmentID is the environment being rendered (types.ProjectConfig.EnvironmentID). Secret
	// environment variables name their store entries with it (SecretEnvRef); empty → a service with
	// secret variables gets none of them, reported (fail-closed). Nothing else reads it.
	EnvironmentID string
	// Provider is the cloud the project provisioned on (a types.CloudProvider value) — it selects
	// the per-cloud tofu endpoint output keys a binding's endpoint facet resolves from. Empty → no
	// endpoint resolves (every endpoint facet is reported unresolvable, fail-closed).
	Provider string
	// Databases are the project's database resources — the lookup source for whether a
	// service→database binding uses keyless IAM/AAD auth (db.IamAuth) instead of a password secret
	// (#722). The binding target names the database; matched by Name.
	Databases []types.ProjectDatabaseConfig
	// RunnerImage is the alethia runner image ref (it carries the `db-token` refresher subcommand
	// the Azure keyless sidecar runs). Empty → Azure keyless fails closed (reported), never a
	// half-wired pod.
	RunnerImage string
	// ImagePullSecrets are dockerconfigjson Secret names attached to every generated app pod so the
	// kubelet can pull from a private, non-native registry connector (dockerhub/ghcr/…). Empty → none
	// (public image or own-account ECR/GAR/AR via node auth). The provisioner derives this from the
	// project's selected pluggable registry (categories.DominantRegistryPullSecret).
	ImagePullSecrets []string
	// SecretStores maps a project secret's NAME → the pluggable SaaS ClusterSecretStore that can read
	// it (the runtime-read lane's secretstore-<slug> + the value property). It is the single source of
	// truth shared by BOTH binding lanes: resolveBindings emits a workload secretKeyRef for a
	// secret-kind binding ONLY when its target secret has a readable store here, and
	// writeBindingExternalSecrets renders the matching ExternalSecret from the SAME entry — so the two
	// never disagree about which secret bindings are satisfiable. A secret whose provider is
	// native/excluded (no read path) is ABSENT here, so its binding is reported unresolved (fail-closed).
	// The provisioner builds it from vc.Secrets + categories.IsSaaSSecretStore. Nil/empty is fine.
	SecretStores map[string]SecretStoreRef
}

// WriteManifests renders the apps and writes each "<name>.yaml" into dir (created if
// needed). The caller (the runner's deploy step) then commits dir to the GitOps repo
// ArgoCD syncs. Returns the filenames written.
func WriteManifests(dir string, apps []App) ([]string, error) {
	files, err := GenerateManifests(apps)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir %s: %w", dir, err)
	}
	written := make([]string, 0, len(files))
	for name, yaml := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(yaml), 0o644); err != nil {
			return nil, fmt.Errorf("write %s: %w", name, err)
		}
		written = append(written, name)
	}
	sort.Strings(written)
	return written, nil
}

// dnsLabelMaxLen is the RFC-1123 DNS label length limit kubernetes enforces on resource names and
// on label values. Nothing downstream of here re-checks it: the rendered name becomes the Service
// name and the app.kubernetes.io/name label on the Deployment, its pod template and its selector,
// and console-side validation carries no maximum. So an over-long name used to be committed to the
// GitOps repo and only rejected by the API server, on every sync, long after the deploy reported
// success (#2056).
const dnsLabelMaxLen = 63

// dns1123 lowercases + strips a string to a valid DNS-1123 label (<=63 chars).
func dns1123(s string) string {
	return dns1123Max(s, dnsLabelMaxLen)
}

// serviceNames pulls the raw, un-normalized names out of a service list, so NameCollisions is
// given exactly what the user typed and can name it back to them.
func serviceNames(services []types.ProjectServiceConfig) []string {
	out := make([]string, 0, len(services))
	for _, s := range services {
		out = append(out, s.Name)
	}
	return out
}

// quoteAll quotes each name for a message, so a name that is empty or all whitespace is still
// visible in the sentence that refuses it.
func quoteAll(names []string) []string {
	out := make([]string, 0, len(names))
	for _, n := range names {
		out = append(out, fmt.Sprintf("%q", n))
	}
	return out
}

// NameCollision is one normalized label that two or more distinct inputs claim.
type NameCollision struct {
	// Label is the dns1123 result they all collapse onto.
	Label string
	// Names are the original inputs, in the order given, that produced it.
	Names []string
}

// NameCollisions reports every group of inputs that dns1123 collapses onto one label.
//
// This exists so the collision has ONE definition (#2234). dns1123 is lossy in three separate
// ways — case ("api"/"API"), separator folding ("a.b"/"a-b"/"a_b"), and truncation at 63
// characters — and any caller re-deriving "do these clash?" would be re-deriving that lossiness
// too. The rule belongs next to the function that causes it.
//
// Callers use it at two different altitudes, deliberately:
//
//   - cloud.ValidateConfig REFUSES the project before a deploy starts, naming both services. That
//     is the fix a user can act on, and it happens before any manifest is written.
//   - FromServices REPORTS through `skipped` and renders neither loser. That is the belt: nothing
//     reaching the renderer by another path can silently produce two manifests for one object.
//
// Inputs that normalize to the empty label are grouped like any other — an all-punctuation name is
// as unusable as a duplicate, and reporting it here is better than emitting a nameless object.
func NameCollisions(names []string) []NameCollision {
	order := make([]string, 0, len(names))
	byLabel := map[string][]string{}
	for _, n := range names {
		l := dns1123(n)
		if _, seen := byLabel[l]; !seen {
			order = append(order, l)
		}
		byLabel[l] = append(byLabel[l], n)
	}
	out := make([]NameCollision, 0)
	for _, l := range order {
		if len(byLabel[l]) > 1 {
			out = append(out, NameCollision{Label: l, Names: byLabel[l]})
		}
	}
	return out
}

// dns1123Max is dns1123 bounded to max characters. The cap is applied BEFORE the final hyphen
// trim, so a truncation that lands on a '-' cannot leave a trailing hyphen — itself invalid in a
// DNS-1123 label. A caller that composes a name out of several parts (BindingSecretName,
// BootstrapJobName) still gets the whole composed string bounded, because it passes that string
// through dns1123 as a unit.
//
// Mirrors packages/core/imagebuild.dns1123Max, which is the reference implementation; the copy is
// deliberate so each package owns its scope and neither depends on the other's internals. Change
// both together.
func dns1123Max(s string, max int) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '-' || r == '_' || r == '/' || r == ' ' || r == '.':
			b.WriteRune('-')
		}
	}
	out := b.String()
	if max > 0 && len(out) > max {
		out = out[:max]
	}
	return strings.Trim(out, "-")
}
