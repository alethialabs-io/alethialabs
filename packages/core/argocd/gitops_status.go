// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

// GitOps wiring failure steps — the FailedStep vocabulary. Each maps 1:1 to a hard-fail
// return in the provisioner's GitOps bootstrap (deploy.go), so the console can key an
// actionable fix hint off the step instead of parsing the error text.
const (
	GitopsStepArgocdInstall    = "argocd_install"
	GitopsStepGitToken         = "git_token"
	GitopsStepRepoCredentials  = "repo_credentials"
	GitopsStepTemplatesMissing = "templates_missing"
	GitopsStepRender           = "render"
	GitopsStepApply            = "apply"
)

// UserAppsApplicationName is the ArgoCD Application that syncs the ROOT of the customer's apps
// path (infra/templates/argocd/user-apps.yaml). Since #10677 the services Alethia renders are each
// their own Application (ServiceAppName, SharedAppName, labelled AppsUnitLabel), so this one holds
// the customer's own root files and any pre-split service not yet moved; readGitopsSnapshot folds
// the per-service Applications in (ReadOwnedAppsStatus).
const UserAppsApplicationName = "apps"

// GitopsStatus is the GitOps-wiring outcome + apps-Application health snapshot for one
// deploy (or one day-2 inspection). It rides execution_metadata as `gitops_status` and
// mirrors the TS GitopsStatusReport in apps/console/types/jsonb.types.ts. Fail-loud
// contract: when FailedStep is set the deploy died INSIDE the wiring, so no health was
// read — the console must render every component Unknown, never a stale pass.
type GitopsStatus struct {
	// Mode is "gitops" when an apps destination repo is wired, "direct" otherwise.
	Mode string `json:"mode"`
	// AppsRepo is the customer's apps destination repo URL (gitops mode only).
	AppsRepo string `json:"apps_repo,omitempty"`
	// ArgocdApp is the ArgoCD Application syncing the apps repo ("apps").
	ArgocdApp string `json:"argocd_app,omitempty"`
	// Revision is the apps Application's status.sync.revision — the deployed commit.
	Revision string `json:"revision,omitempty"`
	// FailedStep is set ONLY when the deploy failed inside the GitOps wiring; one of
	// the GitopsStep* constants. Empty = the wiring did not fail (or never ran).
	FailedStep string `json:"failed_step,omitempty"`
	// Error is the wiring failure message, token-sanitized (see SanitizeGitopsError) —
	// the metadata scrub is key-based and cannot catch a token embedded in a value.
	Error string `json:"error,omitempty"`
	// AppHealth is the whole apps Application's aggregate health/sync — the honest
	// fallback row when per-resource health is unavailable.
	AppHealth *AddOnHealth `json:"app_health,omitempty"`
	// Services is per-workload health parsed from the apps Application's
	// status.resources (kind Deployment/StatefulSet/DaemonSet/Rollout), keyed by
	// resource name. Empty when resources were unreadable — an honest unknown.
	Services map[string]ServiceHealth `json:"services,omitempty"`
	// ManifestWarnings are non-fatal issues found while GENERATING the app manifests: a
	// service skipped (unbuilt image / unsupported workload type), a binding endpoint that
	// couldn't be resolved (fail-closed, #710), or a credential facet with no materializable
	// secret. They explain why a rendered service may boot misconfigured — surfaced so the
	// operator sees them without digging through raw deploy logs. The add-on stage appends one more
	// kind: a BYO chart the runner refused to deploy because its namespace is malformed or reserved
	// for the platform (#6439). The post-apply cluster bootstrap prepends its own (#9678): an
	// optional step that did not complete (the external-secrets store, the cert-manager issuer, a
	// stale object it could not remove) and, on a failed deploy, the required step that failed it.
	// Contains NO secret values (env/kind/facet/provider names, add-on ids
	// and namespaces only). Empty ⇒ generation was clean, no BYO chart was refused and every bootstrap
	// step completed (generation is skipped for a bring-your-own manifests repo).
	ManifestWarnings []string `json:"manifest_warnings,omitempty"`
	// ByoAdmission is each bring-your-own namespace's admission mode as this deploy left it, and what
	// its rules refuse there (#6541). Empty when the environment has no BYO chart, or when the deploy
	// did not reach the BYO stage.
	ByoAdmission []ByoAdmissionNamespaceStatus `json:"byo_admission,omitempty"`
	// AddonDrift is every GitOps-mode add-on whose seeded `addons/<id>.yaml` installs an older chart
	// than this deploy would seed (#6537, #6549). It is the structured form of the drift warning, so
	// the console can attach an action to the add-on it names instead of showing a sentence. Empty
	// when no GitOps add-on has drifted, or when the deploy did not reach the GitOps write.
	AddonDrift []AddonDriftStatus `json:"addon_drift,omitempty"`
	// Certificates is each public service's cert-manager Certificate that is not Ready, keyed by
	// the service's name (#10685): the Certificate an Ingress asks for through
	// `cert-manager.io/cluster-issuer` is named after the Ingress's TLS secret, `<service>-tls`.
	// Empty when every certificate is issued, when the cluster runs no cert-manager (AWS serves
	// ACM's certificate from the load balancer) or when the read failed; a failed read is never
	// reported as an issued certificate, it is simply absent.
	Certificates map[string]CertificateStatus `json:"certificates,omitempty"`
}

// CertificateStatus is why one cert-manager Certificate is not Ready. Mirrors the TS
// `GitopsCertificateStatus` in apps/console/types/jsonb.types.ts. It carries cert-manager's and
// the ACME server's own words and a DNS name, never a key or a token.
type CertificateStatus struct {
	// Reason is the Ready condition's reason (`Issuing`, `Failed`, `DoesNotExist`).
	Reason string `json:"reason,omitempty"`
	// Message is the Ready condition's message, which names what cert-manager is waiting for.
	Message string `json:"message,omitempty"`
	// Challenge is the reason of an ACME challenge for one of the certificate's names that has not
	// succeeded (`Waiting for DNS-01 challenge propagation: …`); empty when there is none.
	Challenge string `json:"challenge,omitempty"`
}

// AddonDriftStatus is one GitOps-mode add-on whose seeded manifest is behind the version this deploy
// would seed. Mirrors the TS `AddonDriftReport` in apps/console/types/jsonb.types.ts. It holds only
// catalog names, a repo-relative path and version strings — never a value from the file.
type AddonDriftStatus struct {
	// AddonID is the catalog id (`ingress-nginx`).
	AddonID string `json:"addon_id"`
	// File is the manifest's path inside the apps repo (`addons/ingress-nginx.yaml`).
	File string `json:"file"`
	// Chart is the Helm chart the file installs, which is the catalog's chart.
	Chart string `json:"chart"`
	// SeededVersion is the file's `spec.source.targetRevision`, exactly as written.
	SeededVersion string `json:"seeded_version"`
	// DesiredVersion is the version this deploy would seed: the catalog's, or the user's pin.
	DesiredVersion string `json:"desired_version"`
	// Warning is the exact string this deploy ALSO put in ManifestWarnings for this add-on.
	//
	// The sentence stays in ManifestWarnings for this release, so a console that predates
	// `addon_drift` still shows the drift. A console that reads `addon_drift` drops the
	// ManifestWarnings entry equal to this field and renders the structured row instead. Pairing by
	// this exact string, rather than by matching the sentence's wording, means rewording the sentence
	// cannot break the pairing. Remove the ManifestWarnings copy, and then this field, once every
	// console that runners report to reads `addon_drift`, which is the first release after the one
	// that ships it reaches main.
	Warning string `json:"warning"`
}

// ServiceHealth is one workload's ArgoCD resource status inside the apps Application:
// AddOnHealth plus the health MESSAGE ("Deployment exceeded its progress deadline…"),
// which per-resource statuses carry and the console's Deploy tab shows.
type ServiceHealth struct {
	Health string `json:"health"`
	Sync   string `json:"sync"`
	// Message is ArgoCD's per-resource health message; empty when healthy.
	Message string `json:"message,omitempty"`
}

// argoApp is the trimmed shape of `kubectl get application <name> -o json` we read for
// the apps Application — aggregate health/sync plus the per-resource status list that
// ReadAddOnHealth's list-shape (argoAppList) doesn't carry.
type argoApp struct {
	Status struct {
		Health struct {
			Status string `json:"status"`
		} `json:"health"`
		Sync struct {
			Status   string `json:"status"`
			Revision string `json:"revision"`
		} `json:"sync"`
		Resources []struct {
			Kind      string `json:"kind"`
			Name      string `json:"name"`
			Namespace string `json:"namespace"`
			// Status is the per-resource SYNC status (Synced/OutOfSync) — ArgoCD's
			// field name, not to be confused with health.
			Status string `json:"status"`
			Health struct {
				Status  string `json:"status"`
				Message string `json:"message"`
			} `json:"health"`
		} `json:"resources"`
	} `json:"status"`
}

// workloadKinds are the resource kinds that represent a runnable service in the apps
// Application — the rows the console's Deploy tab shows per service.
var workloadKinds = map[string]struct{}{
	"Deployment":  {},
	"StatefulSet": {},
	"DaemonSet":   {},
	"Rollout":     {},
}

// ReadAppsStatus reads the apps Application's aggregate health/sync, its synced git
// revision, and per-workload resource health in one kubectl read. Best-effort like
// ReadAddOnHealth: any failure (kubectl hiccup, app missing, parse error) returns
// Unknown aggregates and a nil services map rather than an error, so a status blip
// never fails a deploy. Callers must treat an empty Services map as "unreadable",
// not "no services".
func ReadAppsStatus(appName string, stdout, stderr io.Writer) (agg AddOnHealth, revision string, services map[string]ServiceHealth) {
	agg = AddOnHealth{Health: "Unknown", Sync: "Unknown"}

	raw, err := utils.ExecuteCommandWithOutput(
		fmt.Sprintf("kubectl get applications.argoproj.io %s -n argocd -o json", appName),
		".",
		nil,
	)
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not read the %s Application status: %v\n", appName, err)
		return agg, "", nil
	}

	agg, revision, services, err = parseAppsStatus([]byte(raw))
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not parse the %s Application status: %v\n", appName, err)
		return AddOnHealth{Health: "Unknown", Sync: "Unknown"}, "", nil
	}
	return agg, revision, services
}

// parseAppsStatus decodes one Application's JSON into the aggregate health/sync, the
// synced revision, and the per-workload service map. Pure — the testable seam under
// ReadAppsStatus.
func parseAppsStatus(raw []byte) (AddOnHealth, string, map[string]ServiceHealth, error) {
	var app argoApp
	if err := json.Unmarshal(raw, &app); err != nil {
		return AddOnHealth{Health: "Unknown", Sync: "Unknown"}, "", nil, err
	}
	agg := AddOnHealth{
		Health: orUnknown(app.Status.Health.Status),
		Sync:   orUnknown(app.Status.Sync.Status),
	}
	services := make(map[string]ServiceHealth)
	for _, r := range app.Status.Resources {
		if _, ok := workloadKinds[r.Kind]; !ok {
			continue
		}
		services[r.Name] = ServiceHealth{
			Health:  orUnknown(r.Health.Status),
			Sync:    orUnknown(r.Status),
			Message: r.Health.Message,
		}
	}
	return agg, app.Status.Sync.Revision, services, nil
}

// certificateList is the trimmed shape of `kubectl get certificates.cert-manager.io -o json`.
type certificateList struct {
	Items []struct {
		Spec struct {
			SecretName string   `json:"secretName"`
			DNSNames   []string `json:"dnsNames"`
		} `json:"spec"`
		Status struct {
			Conditions []struct {
				Type    string `json:"type"`
				Status  string `json:"status"`
				Reason  string `json:"reason"`
				Message string `json:"message"`
			} `json:"conditions"`
		} `json:"status"`
	} `json:"items"`
}

// challengeList is the trimmed shape of `kubectl get challenges.acme.cert-manager.io -o json`.
type challengeList struct {
	Items []struct {
		Spec struct {
			DNSName string `json:"dnsName"`
		} `json:"spec"`
		Status struct {
			State  string `json:"state"`
			Reason string `json:"reason"`
		} `json:"status"`
	} `json:"items"`
}

// certificateSecretSuffix is what the renderer appends to a public service's name to name its TLS
// secret (`spec.tls[].secretName`), and so the Certificate cert-manager creates for it.
const certificateSecretSuffix = "-tls"

// ReadServiceCertificates reads the cert-manager Certificates in namespace and returns why each
// public service's certificate is not Ready, keyed by service name. Best-effort like
// ReadAppsStatus: a cluster without cert-manager, or any failed read, gives nil rather than an
// error, so a status read never fails a deploy. The challenge read is optional on top of it.
func ReadServiceCertificates(namespace string, stderr io.Writer) map[string]CertificateStatus {
	certs, err := utils.ExecuteCommandWithOutput(
		fmt.Sprintf("kubectl get certificates.cert-manager.io -n %s -o json", namespace), ".", nil)
	if err != nil {
		// No cert-manager on this cluster (AWS) is the common case, not a warning.
		if !strings.Contains(err.Error(), "the server doesn't have a resource type") {
			fmt.Fprintf(stderr, "Warning: could not read the certificates in %s: %v\n", namespace, err)
		}
		return nil
	}
	challenges, err := utils.ExecuteCommandWithOutput(
		fmt.Sprintf("kubectl get challenges.acme.cert-manager.io -n %s -o json", namespace), ".", nil)
	if err != nil {
		challenges = ""
	}
	out, err := parseServiceCertificates([]byte(certs), []byte(challenges))
	if err != nil {
		fmt.Fprintf(stderr, "Warning: could not parse the certificates in %s: %v\n", namespace, err)
		return nil
	}
	return out
}

// parseServiceCertificates decodes a Certificate list and, when present, a Challenge list into the
// not-Ready certificates keyed by service name. Only certificates whose secret follows the
// renderer's `<service>-tls` convention are kept, so a customer's own Certificate is never shown as
// a service's. An empty or unparseable challenge list is ignored. Pure: the testable seam under
// ReadServiceCertificates.
func parseServiceCertificates(certsJSON, challengesJSON []byte) (map[string]CertificateStatus, error) {
	var certs certificateList
	if err := json.Unmarshal(certsJSON, &certs); err != nil {
		return nil, err
	}
	failingChallenge := map[string]string{}
	var chs challengeList
	if len(challengesJSON) > 0 && json.Unmarshal(challengesJSON, &chs) == nil {
		for _, c := range chs.Items {
			if c.Status.State != "valid" && c.Status.Reason != "" && c.Spec.DNSName != "" {
				failingChallenge[c.Spec.DNSName] = c.Status.Reason
			}
		}
	}
	out := map[string]CertificateStatus{}
	for _, c := range certs.Items {
		service, ok := strings.CutSuffix(c.Spec.SecretName, certificateSecretSuffix)
		if !ok || service == "" {
			continue
		}
		st := CertificateStatus{Reason: "Pending", Message: "cert-manager has not reported on this certificate yet"}
		for _, cond := range c.Status.Conditions {
			if cond.Type != "Ready" {
				continue
			}
			if cond.Status == "True" {
				st = CertificateStatus{}
				break
			}
			st = CertificateStatus{Reason: cond.Reason, Message: cond.Message}
		}
		if st == (CertificateStatus{}) {
			continue
		}
		for _, name := range c.Spec.DNSNames {
			if reason, ok := failingChallenge[name]; ok {
				st.Challenge = reason
				break
			}
		}
		out[service] = st
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// RedactTokens replaces every non-empty token in s with [REDACTED]. Use it on any error/log text
// that can carry a git credential before it leaves the sandbox into result.json / a job log: the
// runner's metadata scrub is KEY-based (it never inspects values), and a git/kubectl failure can
// echo a tokened remote URL. Pass EVERY token that could appear — the apps-repo GitAccessToken AND
// every per-repo BYO token — since the scrub only knows the values it's given (#948). Safe on empty
// tokens and an empty list.
func RedactTokens(s string, tokens ...string) string {
	for _, t := range tokens {
		if t != "" {
			s = strings.ReplaceAll(s, t, "[REDACTED]")
		}
	}
	return s
}

// SanitizeGitopsError renders err for execution_metadata with every supplied git token redacted.
// Variadic so a caller can pass both the apps-repo token and every BYO per-repo token — a tokened
// remote URL in the error text must be scrubbed before it crosses result.json. Safe on a nil err.
func SanitizeGitopsError(err error, tokens ...string) string {
	if err == nil {
		return ""
	}
	return RedactTokens(err.Error(), tokens...)
}
