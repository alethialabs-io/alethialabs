// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"strings"
	"testing"
)

// decisionFor returns the decision for a given service, failing the test if absent.
func decisionFor(t *testing.T, decisions []InfraServiceDecision, service string) InfraServiceDecision {
	t.Helper()
	for _, d := range decisions {
		if d.Service == service {
			return d
		}
	}
	t.Fatalf("no decision recorded for service %q", service)
	return InfraServiceDecision{}
}

// assertAllReasonsNonEmpty enforces the "honest N/A" contract: every decision — installed
// or skipped — must carry a non-empty reason.
func assertAllReasonsNonEmpty(t *testing.T, decisions []InfraServiceDecision) {
	t.Helper()
	// One per unconditional service: external-dns, external-secrets-store, cert-manager,
	// ingress, storage-class, argocd-url, apps-repo, waf. The conditionally appended records
	// (*-xacct, and since #10685 ingress-traefik and cert-manager-hetzner-webhook) are not counted.
	unconditional := 0
	for _, d := range decisions {
		switch d.Service {
		case "external-secrets-store-xacct", "ingress-traefik", "cert-manager-hetzner-webhook":
		default:
			unconditional++
		}
	}
	if unconditional != 8 {
		t.Fatalf("expected 8 unconditional decisions (one per service), got %d", unconditional)
	}
	for _, d := range decisions {
		if strings.TrimSpace(d.Reason) == "" {
			t.Errorf("decision for %q (%s) has an empty reason", d.Service, d.Status)
		}
		if d.Status != infraStatusInstalled && d.Status != infraStatusSkipped {
			t.Errorf("decision for %q has unexpected status %q", d.Service, d.Status)
		}
	}
}

func TestInfraServiceDecisions_AWS(t *testing.T) {
	f := &InfraFacts{
		Provider:               "aws",
		DNSEnabled:             true,
		DomainName:             "example.com",
		DNSCredentialPresent:   true,
		ACMCertificateArn:      "arn:aws:acm:us-east-1:123:certificate/abc",
		IRSAExternalSecretsArn: "arn:aws:iam::123:role/eso",
		IRSAExternalDNSArn:     "arn:aws:iam::123:role/edns",
	}
	decisions := InfraServiceDecisions(f)
	assertAllReasonsNonEmpty(t, decisions)

	if d := decisionFor(t, decisions, "external-dns"); d.Status != infraStatusInstalled {
		t.Errorf("aws external-dns: want installed, got %s (%s)", d.Status, d.Reason)
	}
	if d := decisionFor(t, decisions, "external-secrets-store"); d.Status != infraStatusInstalled {
		t.Errorf("aws external-secrets-store: want installed, got %s (%s)", d.Status, d.Reason)
	}
	if d := decisionFor(t, decisions, "argocd-url"); d.Status != infraStatusInstalled {
		t.Errorf("aws argocd-url: want installed, got %s (%s)", d.Status, d.Reason)
	}
	if d := decisionFor(t, decisions, "ingress"); d.Status != infraStatusInstalled {
		t.Errorf("aws ingress: want installed, got %s (%s)", d.Status, d.Reason)
	}
	if d := decisionFor(t, decisions, "storage-class"); d.Status != infraStatusInstalled {
		t.Errorf("aws storage-class: want installed, got %s (%s)", d.Status, d.Reason)
	}
}

func TestInfraServiceDecisions_Hetzner(t *testing.T) {
	// With a Cloud API token present, external-dns installs via the Hetzner webhook.
	withToken := &InfraFacts{
		Provider:             "hetzner",
		DNSEnabled:           true,
		DomainName:           "example.com",
		DNSCredentialPresent: true,
	}
	decisions := InfraServiceDecisions(withToken)
	assertAllReasonsNonEmpty(t, decisions)

	if d := decisionFor(t, decisions, "external-dns"); d.Status != infraStatusInstalled {
		t.Errorf("hetzner external-dns (token present): want installed, got %s (%s)", d.Status, d.Reason)
	}

	// Without the token, external-dns is skipped with the connect-a-token reason.
	noToken := &InfraFacts{
		Provider:             "hetzner",
		DNSEnabled:           true,
		DomainName:           "example.com",
		DNSCredentialPresent: false,
	}
	decisions = InfraServiceDecisions(noToken)
	assertAllReasonsNonEmpty(t, decisions)

	edns := decisionFor(t, decisions, "external-dns")
	if edns.Status != infraStatusSkipped {
		t.Errorf("hetzner external-dns (no token): want skipped, got %s", edns.Status)
	}
	if !strings.Contains(strings.ToLower(edns.Reason), "hetzner cloud api token") {
		t.Errorf("hetzner external-dns skip reason should mention the Cloud API token, got %q", edns.Reason)
	}

	// Hetzner's store decision has TWO branches since #2432, and a decision that mirrors only one of
	// them is the failure this repo has already paid for: with no `secret` declared the platform
	// installs no Vault and the store is honestly skipped; with one declared it installs both and the
	// decision must say INSTALLED, or the console reports a skip while ESO is resolving secrets.
	store := decisionFor(t, decisions, "external-secrets-store")
	if store.Status != infraStatusSkipped {
		t.Errorf("hetzner external-secrets-store (no secret declared): want skipped, got %s", store.Status)
	}
	if !strings.Contains(strings.ToLower(store.Reason), "declares no secret") {
		t.Errorf("hetzner secret-store skip reason should say WHICH of the two reasons it is, got %q", store.Reason)
	}

	withVault := decisionFor(t, InfraServiceDecisions(&InfraFacts{
		Provider: "hetzner", HetznerInClusterVault: true,
	}), "external-secrets-store")
	if withVault.Status != infraStatusInstalled {
		t.Errorf("hetzner external-secrets-store (in-cluster Vault wired): want installed, got %s (%s)", withVault.Status, withVault.Reason)
	}
	if !strings.Contains(strings.ToLower(withVault.Reason), "in-cluster") {
		t.Errorf("hetzner secret-store install reason should say the Vault is in-cluster, got %q", withVault.Reason)
	}

	if d := decisionFor(t, decisions, "storage-class"); d.Status != infraStatusInstalled {
		t.Errorf("hetzner storage-class: want installed, got %s (%s)", d.Status, d.Reason)
	}
	if d := decisionFor(t, decisions, "argocd-url"); d.Status != infraStatusSkipped {
		t.Errorf("hetzner argocd-url: want skipped, got %s (%s)", d.Status, d.Reason)
	}
}

func TestInfraServiceDecisions_Alibaba(t *testing.T) {
	f := &InfraFacts{
		Provider:                      "alibaba",
		DNSEnabled:                    true,
		DomainName:                    "example.com",
		DNSCredentialPresent:          true,
		AlibabaExternalSecretsRoleArn: "acs:ram::123:role/eso",
	}
	decisions := InfraServiceDecisions(f)
	assertAllReasonsNonEmpty(t, decisions)

	edns := decisionFor(t, decisions, "external-dns")
	if edns.Status != infraStatusSkipped {
		t.Errorf("alibaba external-dns: want skipped, got %s", edns.Status)
	}
	if !strings.Contains(edns.Reason, "#5019") {
		t.Errorf("alibaba external-dns skip reason should cite external-dns#5019, got %q", edns.Reason)
	}

	if d := decisionFor(t, decisions, "external-secrets-store"); d.Status != infraStatusInstalled {
		t.Errorf("alibaba external-secrets-store: want installed, got %s (%s)", d.Status, d.Reason)
	}
}

func TestInfraServiceDecisions_DNSDisabled(t *testing.T) {
	f := &InfraFacts{
		Provider:               "aws",
		DNSEnabled:             false,
		DomainName:             "example.com",
		IRSAExternalSecretsArn: "arn:aws:iam::123:role/eso",
		ACMCertificateArn:      "arn:aws:acm:us-east-1:123:certificate/abc",
	}
	decisions := InfraServiceDecisions(f)
	assertAllReasonsNonEmpty(t, decisions)

	edns := decisionFor(t, decisions, "external-dns")
	if edns.Status != infraStatusSkipped {
		t.Errorf("dns-disabled external-dns: want skipped, got %s", edns.Status)
	}
	if !strings.Contains(strings.ToLower(edns.Reason), "dns is disabled") {
		t.Errorf("dns-disabled skip reason should say DNS is disabled, got %q", edns.Reason)
	}
	// The rest of the services are unaffected by DNS being off.
	if d := decisionFor(t, decisions, "external-secrets-store"); d.Status != infraStatusInstalled {
		t.Errorf("dns-disabled external-secrets-store (aws): want installed, got %s", d.Status)
	}
}

func TestInfraServiceDecisions_GCPMissingWorkloadIdentity(t *testing.T) {
	// DNS on + domain set, but no external-dns WI SA output → honest skip citing WI.
	f := &InfraFacts{
		Provider:             "gcp",
		DNSEnabled:           true,
		DomainName:           "example.com",
		DNSCredentialPresent: true,
	}
	decisions := InfraServiceDecisions(f)
	assertAllReasonsNonEmpty(t, decisions)

	edns := decisionFor(t, decisions, "external-dns")
	if edns.Status != infraStatusSkipped {
		t.Errorf("gcp external-dns (no WI): want skipped, got %s", edns.Status)
	}
	if !strings.Contains(strings.ToLower(edns.Reason), "workload identity") {
		t.Errorf("gcp external-dns skip reason should mention workload identity, got %q", edns.Reason)
	}
}

func TestInfraServiceDecisions_AppsRepo(t *testing.T) {
	// BYOC A0.6: the apps-repo decision mirrors the user-apps.yaml render gate
	// ({{- if .AppsDestinationRepo }}). With a repo wired it is "installed" (repo-apps
	// credentialed + the "apps" app-of-apps rendered); with none it is a clean "skipped".
	// The T2 harness derives the "apps" Application from THIS decision, so the gate must be
	// exact — never installed without an actual repo.
	with := decisionFor(t, InfraServiceDecisions(&InfraFacts{AppsDestinationRepo: "https://github.com/acme/apps"}), "apps-repo")
	if with.Status != infraStatusInstalled {
		t.Errorf("apps-repo (repo wired): want installed, got %s (%s)", with.Status, with.Reason)
	}
	if !strings.Contains(strings.ToLower(with.Reason), "repo-apps") {
		t.Errorf("apps-repo installed reason should name the repo-apps credential, got %q", with.Reason)
	}

	without := decisionFor(t, InfraServiceDecisions(&InfraFacts{}), "apps-repo")
	if without.Status != infraStatusSkipped {
		t.Errorf("apps-repo (no repo): want skipped, got %s (%s)", without.Status, without.Reason)
	}
}

// hasDecision reports whether a service was recorded at all (the *-xacct decision is
// CONDITIONALLY appended, so absence is a meaningful outcome, not a test failure).
func hasDecision(decisions []InfraServiceDecision, service string) bool {
	for _, d := range decisions {
		if d.Service == service {
			return true
		}
	}
	return false
}

const xacctSvc = "external-secrets-store-xacct"

// The cross-account store is OPT-IN: with no cross-account target selected, no decision is recorded
// at all — the common-case list must stay uncluttered rather than carry a permanent "skipped" row.
func TestInfraServiceDecisions_XacctNotSelected(t *testing.T) {
	for name, f := range map[string]*InfraFacts{
		"zero value":                      {},
		"aws with only the native store":  {Provider: "aws", IRSAExternalSecretsArn: "arn:aws:iam::1:role/eso"},
		"gcp with only the native store":  {Provider: "gcp", GCPExternalSecretsSA: "eso@p.iam.gserviceaccount.com"},
		"hetzner (no cloud secret store)": {Provider: "hetzner"},
	} {
		if hasDecision(InfraServiceDecisions(f), xacctSvc) {
			t.Errorf("%s: recorded a %s decision without a cross-account target selected", name, xacctSvc)
		}
	}
}

// Selected + the cluster's own external-secrets identity present ⇒ installed on every cloud, with a
// reason that names the backend so the console can render it truthfully.
func TestInfraServiceDecisions_XacctInstalled(t *testing.T) {
	cases := map[string]struct {
		facts       *InfraFacts
		wantBackend string
	}{
		"aws": {&InfraFacts{Provider: "aws", IRSAExternalSecretsArn: "arn:aws:iam::1:role/eso",
			SecretsXacctRef: "arn:aws:iam::999:role/read"}, "AWS Secrets Manager"},
		"gcp": {&InfraFacts{Provider: "gcp", GCPExternalSecretsSA: "eso@p.iam.gserviceaccount.com",
			SecretsXacctProjectID: "secrets-project-b"}, "GCP Secret Manager"},
		"azure": {&InfraFacts{Provider: "azure", AzureExternalSecretsClient: "cid",
			SecretsXacctRef: "https://target.vault.azure.net/"}, "Azure Key Vault"},
		"alibaba": {&InfraFacts{Provider: "alibaba", AlibabaExternalSecretsRoleArn: "acs:ram::1:role/eso",
			SecretsXacctRef: "acs:ram::999:role/read", SecretsXacctOIDCProviderRef: "acs:ram::999:oidc-provider/ack"}, "Alibaba KMS"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			d := decisionFor(t, InfraServiceDecisions(c.facts), xacctSvc)
			if d.Status != infraStatusInstalled {
				t.Fatalf("want installed, got %s (%s)", d.Status, d.Reason)
			}
			if !strings.Contains(d.Reason, c.wantBackend) {
				t.Errorf("reason should name the backend %q, got %q", c.wantBackend, d.Reason)
			}
		})
	}
}

// FAIL-CLOSED: a target selected but the CLUSTER's own external-secrets identity missing ⇒ skipped
// with a reason, never installed. ESO would have nothing to authenticate the cross-account read as.
func TestInfraServiceDecisions_XacctSkippedFailClosed(t *testing.T) {
	cases := map[string]*InfraFacts{
		"aws without IRSA":                {Provider: "aws", SecretsXacctRef: "arn:aws:iam::999:role/read"},
		"gcp without the ESO GSA":         {Provider: "gcp", SecretsXacctProjectID: "secrets-project-b"},
		"azure without the MI client id":  {Provider: "azure", SecretsXacctRef: "https://target.vault.azure.net/"},
		"alibaba without the RRSA role":   {Provider: "alibaba", SecretsXacctRef: "acs:ram::999:role/read", SecretsXacctOIDCProviderRef: "acs:ram::999:oidc-provider/ack"},
		"alibaba without the target OIDC": {Provider: "alibaba", AlibabaExternalSecretsRoleArn: "acs:ram::1:role/eso", SecretsXacctRef: "acs:ram::999:role/read"},
		"a cloud with no xacct store":     {Provider: "hetzner", SecretsXacctRef: "whatever"},
	}
	for name, f := range cases {
		t.Run(name, func(t *testing.T) {
			d := decisionFor(t, InfraServiceDecisions(f), xacctSvc)
			if d.Status != infraStatusSkipped {
				t.Fatalf("want skipped (fail-closed), got %s (%s)", d.Status, d.Reason)
			}
			if d.Reason == "" {
				t.Error("a skip must carry a reason — the honest-N/A contract")
			}
		})
	}
}

// The decision and the render must agree: "installed" ⟺ the template actually emitted the store.
// They used to be independent hand-written condition lists and had already diverged — facts with an
// IRSA role and a GCP-shaped target satisfied the decision's aws branch (which checked only IRSA)
// and reported installed, while the template's aws branch, which also requires SecretsXacctRef,
// rendered nothing. A workload could then be pointed at a store that was never applied.
func TestInfraServiceDecisions_XacctMirrorsRenderGate(t *testing.T) {
	factMatrix := []*InfraFacts{
		{Provider: "aws", IRSAExternalSecretsArn: "arn:aws:iam::1:role/eso", SecretsXacctRef: "arn:aws:iam::999:role/read"},
		{Provider: "aws", IRSAExternalSecretsArn: "arn:aws:iam::1:role/eso", SecretsXacctProjectID: "p"}, // the divergence case
		{Provider: "aws", SecretsXacctRef: "arn:aws:iam::999:role/read"},
		{Provider: "gcp", GCPExternalSecretsSA: "eso@p.iam.gserviceaccount.com", SecretsXacctProjectID: "b"},
		{Provider: "gcp", SecretsXacctProjectID: "b"},
		{Provider: "azure", AzureExternalSecretsClient: "cid", SecretsXacctRef: "https://t.vault.azure.net/"},
		{Provider: "azure", SecretsXacctRef: "https://t.vault.azure.net/"},
		{Provider: "alibaba", AlibabaExternalSecretsRoleArn: "acs:ram::1:role/eso", SecretsXacctRef: "acs:ram::999:role/read", SecretsXacctOIDCProviderRef: "acs:ram::999:oidc-provider/ack"},
		{Provider: "alibaba", AlibabaExternalSecretsRoleArn: "acs:ram::1:role/eso", SecretsXacctRef: "acs:ram::999:role/read"},
		{Provider: "hetzner", SecretsXacctRef: "x"},
	}
	for i, f := range factMatrix {
		m, err := externalSecretsStoreManifest(f)
		if err != nil {
			t.Fatalf("case %d: render: %v", i, err)
		}
		rendered := strings.Contains(m, "-xacct")
		d := decisionFor(t, InfraServiceDecisions(f), xacctSvc)
		installed := d.Status == infraStatusInstalled
		if installed != rendered {
			t.Errorf("case %d (%s): decision installed=%v but the template rendered a store=%v — decision and render have diverged\nreason: %s\nmanifest:\n%s",
				i, f.Provider, installed, rendered, d.Reason, m)
		}
	}
}

// ── waf ──────────────────────────────────────────────────────────────────────────
//
// The WAF decision answers the question the switch could not: "is anything actually being
// inspected?". Every cloud's template can BUILD a web ACL behind the canvas switch, and until
// the ALB annotation landed, every one of them attached it to NOTHING — a project could carry
// the ACL, the bill and zero filtered requests with no record saying so. These cases pin the
// three outcomes apart: attached, built-but-unattached, and never built.

// awsWAFFacts is a fully-wired AWS project (DNS on, ACM cert issued) with the regional web ACL
// present — the only shape in which the annotation actually ships today.
func awsWAFFacts() *InfraFacts {
	return &InfraFacts{
		Provider:          "aws",
		DNSEnabled:        true,
		DomainName:        "example.com",
		ACMCertificateArn: "arn:aws:acm:us-east-1:123:certificate/abc",
		WAFWebACLArn:      "arn:aws:wafv2:us-east-1:123:regional/webacl/app/0c4e",
	}
}

func TestInfraServiceDecisions_WAFAttachedOnAWS(t *testing.T) {
	d := decisionFor(t, InfraServiceDecisions(awsWAFFacts()), "waf")
	if d.Status != infraStatusInstalled {
		t.Fatalf("aws waf (ACL + ingress): want installed, got %s (%s)", d.Status, d.Reason)
	}
	// The reason must carry the ARN and name the annotation — an operator reading the console
	// should be able to check the association without guessing what we did.
	if !strings.Contains(d.Reason, "arn:aws:wafv2:us-east-1:123:regional/webacl/app/0c4e") {
		t.Errorf("waf installed reason should carry the web ACL ARN, got %q", d.Reason)
	}
	if !strings.Contains(d.Reason, "wafv2-acl-arn") {
		t.Errorf("waf installed reason should name the annotation that attaches it, got %q", d.Reason)
	}
}

// The switch off ⇒ no ACL was built at all. The reason must say so and point at the switch,
// NOT at a missing ingress — those are different problems with different fixes.
func TestInfraServiceDecisions_WAFOffOnAWS(t *testing.T) {
	f := awsWAFFacts()
	f.WAFWebACLArn = ""
	d := decisionFor(t, InfraServiceDecisions(f), "waf")
	if d.Status != infraStatusSkipped {
		t.Fatalf("aws waf (switch off): want skipped, got %s (%s)", d.Status, d.Reason)
	}
	if !strings.Contains(strings.ToLower(d.Reason), "no web acl was built") {
		t.Errorf("waf skip reason should say no web ACL was built, got %q", d.Reason)
	}
}

// The dangerous middle case: the ACL exists (and bills) but no ingress carries the annotation,
// so nothing is inspected. Recording this as "installed" would be the exact lie the decision
// exists to prevent.
func TestInfraServiceDecisions_WAFBuiltButNoIngress(t *testing.T) {
	f := awsWAFFacts()
	f.ACMCertificateArn = "" // no ACM cert ⇒ installArgoCD renders no ingress at all
	d := decisionFor(t, InfraServiceDecisions(f), "waf")
	if d.Status != infraStatusSkipped {
		t.Fatalf("aws waf (ACL, no ingress): want skipped, got %s (%s)", d.Status, d.Reason)
	}
	if !strings.Contains(strings.ToLower(d.Reason), "no managed ingress") {
		t.Errorf("waf skip reason should say there is no ingress to attach to, got %q", d.Reason)
	}
}

// Every ingress gate is a conjunction, so its skip reason must name WHICH half was missing:
// "turn DNS on" and "turn the certificate on" are different fixes, and an operator told the wrong
// one goes looking in the wrong place.
//
// Run per cloud that HAS a gate, so an ingress lane adding one to argocdURLGates gets told to
// supply the same three answers rather than inheriting a single sentence covering none of them.
// The AWS certificate arm deliberately keeps the shared default, so that message is pinned too —
// it is the pre-existing behaviour and staying byte-identical is the point.
func TestArgocdURLSkipReasonNamesTheMissingHalf(t *testing.T) {
	clouds := map[string]struct {
		full           func() *InfraFacts
		dropCert       func(*InfraFacts)
		wantNoCertText string
	}{
		"aws": {
			full: func() *InfraFacts {
				return &InfraFacts{Provider: "aws", DNSEnabled: true, DomainName: "example.com",
					ACMCertificateArn: "arn:aws:acm:us-east-1:123:certificate/abc"}
			},
			dropCert:       func(f *InfraFacts) { f.ACMCertificateArn = "" },
			wantNoCertText: "no managed ingress on this cloud yet",
		},
		// GCP's "certificate" is no longer a tofu output — cert-manager issues it (#1858) — so the
		// fully-wired shape is the one CertManagerSolver accepts on this cloud, and dropping the
		// certificate means dropping the thing that lets the solver resolve.
		"gcp": {
			full: func() *InfraFacts {
				return &InfraFacts{Provider: "gcp", DNSEnabled: true, DomainName: "example.com",
					ClusterName: "gke-demo", ManagedCertificate: true,
					GCPExternalDNSSA: "edns@demo.iam.gserviceaccount.com",
					GCPProjectID:     "demo", GCPDNSZoneName: "demo-zone"}
			},
			dropCert:       func(f *InfraFacts) { f.ManagedCertificate = false },
			wantNoCertText: "no managed certificate was requested",
		},
	}
	for cloud, spec := range clouds {
		t.Run(cloud, func(t *testing.T) {
			// Sanity: the fully-wired shape must actually be installed, or the cases below
			// would pass for the wrong reason.
			if d := decisionFor(t, InfraServiceDecisions(spec.full()), "argocd-url"); d.Status != infraStatusInstalled {
				t.Fatalf("fully-wired %s: want installed, got %s (%s)", cloud, d.Status, d.Reason)
			}
			cases := []struct {
				name   string
				mutate func(*InfraFacts)
				want   string
			}{
				{"dns off", func(f *InfraFacts) { f.DNSEnabled = false }, "dns is disabled"},
				{"no domain", func(f *InfraFacts) { f.DomainName = "" }, "no domain is configured"},
				{"no certificate", spec.dropCert, spec.wantNoCertText},
			}
			for _, c := range cases {
				t.Run(c.name, func(t *testing.T) {
					f := spec.full()
					c.mutate(f)
					d := decisionFor(t, InfraServiceDecisions(f), "argocd-url")
					if d.Status != infraStatusSkipped {
						t.Fatalf("want skipped, got %s (%s)", d.Status, d.Reason)
					}
					if !strings.Contains(strings.ToLower(d.Reason), c.want) {
						t.Errorf("skip reason should contain %q, got %q", c.want, d.Reason)
					}
				})
			}
		})
	}
}

// wafWitness is, per cloud, the INDEPENDENT fact that must hold whenever the waf decision says
// "attached" — deliberately written out here rather than re-reading wafAttachments, which would
// make the assertion tautological. Every cloud in wafAttachments must appear (checked below), so
// a lane that adds an attach site is forced to state what its attachment actually depends on.
//
// The two entries are different KINDS of fact on purpose. AWS's bind is a Kubernetes annotation
// on the ArgoCD server ingress, so it cannot exist without that ingress. Azure's is
// `firewall_policy_id` on the Application Gateway, written by the template at apply time — true
// from the moment the gateway exists, with no Ingress object and no ArgoCD URL required. Asserting
// AWS's coupling on Azure would demand a lie.
var wafWitness = map[string]struct {
	name  string
	holds func(f *InfraFacts, decisions []InfraServiceDecision) bool
}{
	"aws": {
		name: "the ArgoCD ingress that carries the annotation (argocd-url installed)",
		holds: func(_ *InfraFacts, decisions []InfraServiceDecision) bool {
			for _, d := range decisions {
				if d.Service == "argocd-url" {
					return d.Status == infraStatusInstalled
				}
			}
			return false
		},
	},
	"gcp": {
		// Same KIND of fact as AWS's, different object: the BackendConfig binds the policy to the
		// GCLB backend service the GKE Ingress provisions, so no Ingress means no backend service
		// to bind to. Added by the merge that brought the GCP lane and this one together — the
		// entry above forced it, which is the point of the fatal check in the test below.
		name: "the GKE Ingress whose backend service the BackendConfig binds (argocd-url installed)",
		holds: func(_ *InfraFacts, decisions []InfraServiceDecision) bool {
			for _, d := range decisions {
				if d.Service == "argocd-url" {
					return d.Status == infraStatusInstalled
				}
			}
			return false
		},
	},
	"azure": {
		name:  "the Application Gateway the policy binds to (AzureAppGatewayName present)",
		holds: func(f *InfraFacts, _ []InfraServiceDecision) bool { return f.AzureAppGatewayName != "" },
	},
}

// The WAF decision must never outrun the thing it binds to: "attached" implies that cloud's
// witness holds, on every fact shape. This is the assertion that stops a web ACL being reported
// as inspecting traffic when it is associated with nothing.
func TestInfraServiceDecisions_WAFNeverOutrunsItsAttachmentSite(t *testing.T) {
	for provider := range wafAttachments {
		if _, ok := wafWitness[provider]; !ok {
			t.Fatalf("provider %q has a wafAttachments entry but no witness in this test — state what its attachment depends on, or the 'attached' claim is asserted against nothing.", provider)
		}
	}
	for _, p := range []string{"aws", "gcp", "azure", "alibaba", "hetzner", "digitalocean"} {
		for _, acl := range []string{"", "acl-ref"} {
			for _, cert := range []string{"", "arn:aws:acm:us-east-1:123:certificate/abc"} {
				for _, gw := range []string{"", "agw-weu-production-alethia-nl"} {
					f := &InfraFacts{Provider: p, DNSEnabled: true, DomainName: "example.com",
						ACMCertificateArn: cert, WAFWebACLArn: acl,
						AzureWAFPolicyID: acl, AzureAppGatewayName: gw, AzureIngressClient: "client-id"}
					decisions := InfraServiceDecisions(f)
					waf := decisionFor(t, decisions, "waf")
					if waf.Status != infraStatusInstalled {
						continue
					}
					w, ok := wafWitness[p]
					if !ok {
						t.Errorf("%s (acl=%q cert=%q gw=%q): waf reported attached on a cloud with no attachment site at all", p, acl, cert, gw)
						continue
					}
					if !w.holds(f, decisions) {
						t.Errorf("%s (acl=%q cert=%q gw=%q): waf reported attached without %s", p, acl, cert, gw, w.name)
					}
				}
			}
		}
	}
}

// THREE clouds EXPORT a WAF reference — aws, gcp and azure — so what this table checks is
// `wafNoACLReason`: the fixture hands every provider an AWS ARN, and a cloud reading a different
// field sees "", which is the "nothing was built" path.
//
// Each must say WHICH of four things it is, so "we did not wire it yet" is never mistaken for
// "this cloud cannot", nor for "you left the switch off", nor for "we do not offer it here":
//
//	· gcp     — its Cloud Armor policy is exported and ATTACHABLE (a BackendConfig binds it to the
//	            GCLB backend service), so the only remaining reason nothing is attached is an unset
//	            switch. Keeping "no ingress to attach it to yet" would send the operator to fix a
//	            gap that no longer exists.
//	· azure   — the same move, one lane later: the Application Gateway its policy binds to via
//	            firewall_policy_id exists, so "no ingress" would now be false here too.
//	· alibaba — the offer is WITHDRAWN (#1841). Its reason must describe an account-level purchase
//	            Alethia will not make, never a switch to turn on. Its own test below pins that
//	            negative, which this table cannot express.
//	· hetzner — sells no managed WAF at all.
//
// Four lanes edited this table in sequence and each edit was independent: alibaba moved out (it
// briefly exported a reference), then gcp's reason moved from the ingress arm to the switch arm,
// then azure's did, then alibaba moved back in with the opposite meaning. The pattern is worth
// naming — every ingress lane that lands makes "no ingress to attach it to yet" false for its own
// cloud, and the row has to move with it.
func TestInfraServiceDecisions_WAFPerCloudSkipReasons(t *testing.T) {
	cases := map[string]string{
		"gcp":     "no cloud armor policy was built",
		"azure":   "no waf policy was built",
		"alibaba": "does not provision a waf on alibaba cloud",
		"hetzner": "sells no managed waf",
	}
	for provider, want := range cases {
		t.Run(provider, func(t *testing.T) {
			// A web ACL ARN on the facts must NOT be enough on a cloud that exports none —
			// the decision is keyed on the cloud, not on a stray field value.
			f := &InfraFacts{Provider: provider, WAFWebACLArn: "arn:aws:wafv2:us-east-1:123:regional/webacl/app/0c4e"}
			d := decisionFor(t, InfraServiceDecisions(f), "waf")
			if d.Status != infraStatusSkipped {
				t.Fatalf("%s waf: want skipped, got %s (%s)", provider, d.Status, d.Reason)
			}
			if !strings.Contains(strings.ToLower(d.Reason), want) {
				t.Errorf("%s waf skip reason should contain %q, got %q", provider, want, d.Reason)
			}
		})
	}
}

// ── alibaba: the offer is withdrawn ──────────────────────────────────────────────
//
// The template briefly bought a WAF 3.0 postpaid instance behind the canvas switch and exported
// `waf_instance_id` so the record could say "built, billed, filtering nothing" (#1842). #1841
// withdrew the offer instead: `alicloud_wafv3_instance` takes no arguments at all, so nothing
// distinguishes two instances, and its create/delete are CreatePostpaidInstance/ReleaseInstance —
// an ACCOUNT-level purchase, which a per-project state model cannot own without one project's
// destroy releasing the firewall of every other project in the account.
//
// So the two states these tests used to separate no longer exist: there is no switch, no instance
// and no reference. What must be pinned now is the opposite — that none of them come back quietly.

// The reason must describe a purchase Alethia will not make, and must NOT promise a switch. This is
// the negative the per-cloud table above cannot express: a substring match would still pass if the
// text drifted back to "turn the WAF switch on", which is a control the canvas now renders disabled.
func TestInfraServiceDecisions_WAFWithdrawnOnAlibaba(t *testing.T) {
	d := decisionFor(t, InfraServiceDecisions(&InfraFacts{Provider: "alibaba"}), "waf")
	if d.Status != infraStatusSkipped {
		t.Fatalf("alibaba waf: want skipped, got %s (%s)", d.Status, d.Reason)
	}
	if !strings.Contains(strings.ToLower(d.Reason), "account-level") {
		t.Errorf("alibaba waf skip reason should name the account-level purchase that forced the withdrawal, got %q", d.Reason)
	}
	for _, forbidden := range []string{"turn the WAF switch on", "turn the waf switch on"} {
		if strings.Contains(d.Reason, forbidden) {
			t.Errorf("alibaba waf skip reason must not promise a switch — the offer is withdrawn (#1841), got %q", d.Reason)
		}
	}
}

// THE FAIL-OPEN GUARD. A managed ArgoCD URL on Alibaba — which the ingress lanes may yet deliver —
// must NOT flip the WAF to "attached". Two independent things stop it and BOTH are asserted here,
// because either one alone would be a silent fail-open if the other were removed:
//
//	· wafWebACLRef exports nothing for alibaba, so there is no reference to attach. A lane that
//	  re-added an arm here would be re-opening the withdrawn offer, and this is where that shows up.
//	· alibaba is ABSENT from wafAttachments, so even a reference could not bind. This is the check
//	  someone deletes because "argocdURLDecision already covers it".
func TestInfraServiceDecisions_WAFNeverAttachesOnAlibabaEvenWithAManagedURL(t *testing.T) {
	// Every WAF-ish field the struct has, so the guard is not passing merely because the fixture
	// is empty.
	f := &InfraFacts{
		Provider:            "alibaba",
		WAFWebACLArn:        "arn:aws:wafv2:us-east-1:123:regional/webacl/app/0c4e",
		GCPArmorPolicy:      "armor-policy",
		AzureWAFPolicyID:    "/subscriptions/x/waf-policy",
		AzureAppGatewayName: "agw-test",
	}
	if ref := wafWebACLRef(f); ref != "" {
		t.Errorf("alibaba must export no WAF reference — the offer is withdrawn (#1841); got %q", ref)
	}
	if _, ok := wafAttachments["alibaba"]; ok {
		t.Error("alibaba gained a wafAttachments entry — it has nothing to bind, and an entry here is what would let a reference report itself attached")
	}

	// Force the ingress half open the only way the table allows, so the test is about the WAF
	// gate rather than about alibaba's current absence from argocdURLGates.
	argocdURLGates["alibaba"] = providerDecision{installedReason: "installed (test fixture)"}
	t.Cleanup(func() { delete(argocdURLGates, "alibaba") })

	if url := decisionFor(t, InfraServiceDecisions(f), "argocd-url"); url.Status != infraStatusInstalled {
		t.Fatalf("fixture did not open the ingress half: argocd-url = %s (%s)", url.Status, url.Reason)
	}
	d := decisionFor(t, InfraServiceDecisions(f), "waf")
	if d.Status != infraStatusSkipped {
		t.Fatalf("alibaba waf must stay skipped even with a managed ArgoCD URL — nothing is built and nothing could bind it; got %s (%s)", d.Status, d.Reason)
	}
}

// The clouds that can BIND a WAF must be a subset of the clouds that wire an ingress controller:
// a cloud claiming an attach mechanism with no controller has nothing to bind to. Holds for both
// mechanisms in the table — AWS annotates an Ingress the ALB controller reconciles, and Azure sets
// firewall_policy_id on the Application Gateway that AGIC reconciles onto.
func TestWAFAttachTableIsASubsetOfTheIngressControllers(t *testing.T) {
	for provider := range wafAttachments {
		if _, ok := ingressControllers[provider]; !ok {
			t.Errorf("provider %q claims it can bind a WAF but wires no ingress controller — there is nothing to bind it to.", provider)
		}
	}
}

// ── the per-cloud tables ─────────────────────────────────────────────────────────
//
// The point of the tables is that a cloud is an ENTRY, not another arm of an if/else. These
// pin the behaviour the four ingress lanes are about to build on: a cloud absent from a table
// is a SKIP with the shared reason (fail-closed — it never inherits AWS's claim), and the two
// decisions the lanes touch agree with each other.

func TestIngressDecision_AbsentCloudsSkipWithTheSharedReason(t *testing.T) {
	// gcp AND azure have both left this list, one lane each. GKE's Ingress controller is built into
	// the managed control plane, so gcp's entry is unconditional-installed; azure has an AGIC entry
	// with its own skip reason, which names the Application Gateway it needs rather than the
	// ingress-nginx add-on. Both are asserted positively elsewhere.
	//
	// alibaba stays out of the table ON PURPOSE (ACK ships its own nginx controller — a second one
	// would be the #1722 ownership collision), and hetzner/digitalocean/"" are the fail-closed
	// direction: a cloud absent from the table inherits nothing.
	// hetzner left it with #10685: the platform Traefik is its controller (asserted below).
	for _, p := range []string{"alibaba", "digitalocean", ""} {
		d := decisionFor(t, InfraServiceDecisions(&InfraFacts{Provider: p}), "ingress")
		if d.Status != infraStatusSkipped {
			t.Errorf("%q ingress: want skipped (no table entry), got %s (%s)", p, d.Status, d.Reason)
		}
		if d.Reason != ingressNoControllerReason {
			t.Errorf("%q ingress: want the shared no-controller reason, got %q", p, d.Reason)
		}
	}
	// Both table entries are unconditional, for opposite reasons: AWS installs the ALB controller
	// itself, GCP gets one from GKE. Neither depends on a provisioned fact, so zero-value facts
	// must still report installed.
	for _, p := range []string{"aws", "gcp"} {
		if d := decisionFor(t, InfraServiceDecisions(&InfraFacts{Provider: p}), "ingress"); d.Status != infraStatusInstalled {
			t.Errorf("%s ingress: want installed, got %s (%s)", p, d.Status, d.Reason)
		}
	}
	// GCP's reason must say the controller is the CLOUD's, not ours. An operator reading
	// "installed" needs to know there is no Alethia-managed Application to look at.
	gcp := decisionFor(t, InfraServiceDecisions(&InfraFacts{Provider: "gcp"}), "ingress")
	if !strings.Contains(gcp.Reason, "built-in") || !strings.Contains(gcp.Reason, "gce") {
		t.Errorf("gcp ingress reason must name the built-in `gce` controller, got %q", gcp.Reason)
	}
}

// A cloud in ingressControllers must reach argocdURLGates too, or it ships a controller nobody
// can get a URL out of. Today AWS is the only member of both; the assertion is here so the
// FIRST lane that adds a controller without a URL predicate is told, rather than shipping an
// ingress whose ArgoCD URL silently stays "port-forward".
func TestIngressAndArgocdURLTablesCoverTheSameClouds(t *testing.T) {
	// The documented exclusions: a cloud whose controller serves the project's public services but
	// through which no managed ArgoCD URL is published yet.
	//   hetzner — the platform Traefik (#10685) fronts public services; installArgoCD emits no
	//             ArgoCD Ingress on Hetzner, so its URL stays port-forward until that is built.
	noURLYet := map[string]bool{"hetzner": true}
	for provider := range ingressControllers {
		if _, ok := argocdURLGates[provider]; !ok && !noURLYet[provider] {
			t.Errorf("provider %q has an ingress controller but no argocdURLGates entry — a managed ingress with no managed URL. Add its predicate (what makes the ArgoCD URL reachable on that cloud) or document the exclusion.", provider)
		}
	}
	for provider := range argocdURLGates {
		if _, ok := ingressControllers[provider]; !ok {
			t.Errorf("provider %q claims a managed ArgoCD URL but wires no ingress controller — the URL would resolve nowhere.", provider)
		}
	}
}

// perProviderDecision is the shared evaluator both tables run through; these are its edges.
func TestPerProviderDecision_TableSemantics(t *testing.T) {
	const def = "default skip"
	table := map[string]providerDecision{
		"unconditional": {installedReason: "in"},
		"conditional": {
			installed:       func(f *InfraFacts) bool { return f.ClusterName != "" },
			installedReason: "in",
			skippedReason:   func(*InfraFacts) string { return "specific skip" },
		},
		"conditional without its own skip reason": {
			installed:       func(f *InfraFacts) bool { return f.ClusterName != "" },
			installedReason: "in",
		},
		// A skippedReason that declines to speak for THIS shape of miss. The "" return is how
		// a per-cloud reason function covers only the arms it has something specific to say
		// about and leaves the rest to the shared default — awsArgocdURLSkipReason does exactly
		// this for the missing-certificate case, to stay byte-identical to the pre-gate reason.
		"conditional whose skip reason returns empty": {
			installed:       func(f *InfraFacts) bool { return f.ClusterName != "" },
			installedReason: "in",
			skippedReason:   func(*InfraFacts) string { return "" },
		},
	}
	cases := []struct {
		provider, cluster, wantStatus, wantReason string
	}{
		{"unconditional", "", infraStatusInstalled, "in"},
		{"conditional", "c", infraStatusInstalled, "in"},
		{"conditional", "", infraStatusSkipped, "specific skip"},
		{"conditional without its own skip reason", "", infraStatusSkipped, def},
		{"conditional whose skip reason returns empty", "", infraStatusSkipped, def},
		{"absent from the table", "c", infraStatusSkipped, def},
	}
	for _, c := range cases {
		d := perProviderDecision("svc", &InfraFacts{Provider: c.provider, ClusterName: c.cluster}, table, def)
		if d.Service != "svc" || d.Status != c.wantStatus || d.Reason != c.wantReason {
			t.Errorf("perProviderDecision(%q, cluster=%q) = %+v, want status %s reason %q",
				c.provider, c.cluster, d, c.wantStatus, c.wantReason)
		}
	}
}

// ── azure: Application Gateway + AGIC, and the WAF policy it binds ─────────────────────────────
//
// The Azure lane is the first cloud whose WAF attachment is a TOFU fact rather than a Kubernetes
// one, so these cover the three outcomes independently of anything ArgoCD does.

// azureGatewayFacts is a fully-wired Azure project: the gateway is provisioned, AGIC's identity
// was federated, and the WAF switch built a policy the template bound to the gateway.
func azureGatewayFacts() *InfraFacts {
	return &InfraFacts{
		Provider:            "azure",
		AzureSubscriptionID: "00000000-0000-0000-0000-000000000001",
		AzureResourceGroup:  "rg-alethia-nl-production",
		AzureIngressClient:  "00000000-0000-0000-0000-0000000000dd",
		AzureAppGatewayName: "agw-weu-production-alethia-nl",
		AzureWAFPolicyID:    "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-alethia-nl-production/providers/Microsoft.Network/applicationGatewayWebApplicationFirewallPolicies/alethia-nl-production-waf",
	}
}

func TestIngressDecision_AzureInstallsAGIC(t *testing.T) {
	d := decisionFor(t, InfraServiceDecisions(azureGatewayFacts()), "ingress")
	if d.Status != infraStatusInstalled {
		t.Fatalf("azure ingress: want installed, got %s (%s)", d.Status, d.Reason)
	}
	// The reason must name the ingressClassName an operator has to put on their Ingress, or the
	// decision tells them a controller shipped without telling them how to use it.
	if !strings.Contains(d.Reason, "azure-application-gateway") {
		t.Errorf("azure ingress reason should name the ingress class, got %q", d.Reason)
	}
}

// Both halves of the gate, one at a time. Either missing means the chart would install a
// controller that authenticates to nothing (no identity) or reconciles onto nothing (no gateway),
// and the render gate in azure-application-gateway-ingress.yaml refuses on exactly the same terms.
func TestIngressDecision_AzureNeedsBothTheGatewayAndTheIdentity(t *testing.T) {
	cases := map[string]func(*InfraFacts){
		"no gateway":  func(f *InfraFacts) { f.AzureAppGatewayName = "" },
		"no identity": func(f *InfraFacts) { f.AzureIngressClient = "" },
		"neither":     func(f *InfraFacts) { f.AzureAppGatewayName, f.AzureIngressClient = "", "" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := azureGatewayFacts()
			mutate(f)
			d := decisionFor(t, InfraServiceDecisions(f), "ingress")
			if d.Status != infraStatusSkipped {
				t.Fatalf("azure ingress (%s): want skipped, got %s (%s)", name, d.Status, d.Reason)
			}
			// The skip must point at the gateway, not at the shared "install ingress-nginx" line —
			// on Azure the fix is a template flag, and the standing cost behind it is the reason
			// the flag exists.
			if !strings.Contains(strings.ToLower(d.Reason), "application gateway") {
				t.Errorf("azure ingress skip reason should name the Application Gateway, got %q", d.Reason)
			}
		})
	}
}

func TestInfraServiceDecisions_WAFAttachedOnAzure(t *testing.T) {
	f := azureGatewayFacts()
	d := decisionFor(t, InfraServiceDecisions(f), "waf")
	if d.Status != infraStatusInstalled {
		t.Fatalf("azure waf (policy + gateway): want installed, got %s (%s)", d.Status, d.Reason)
	}
	if !strings.Contains(d.Reason, f.AzureWAFPolicyID) {
		t.Errorf("azure waf installed reason should carry the policy id, got %q", d.Reason)
	}
	// Name the MECHANISM, and specifically not the AWS one: an operator checking the association
	// in the portal is looking for firewall_policy_id on the gateway, not an Ingress annotation.
	if !strings.Contains(d.Reason, "firewall_policy_id") {
		t.Errorf("azure waf installed reason should name firewall_policy_id, got %q", d.Reason)
	}
	if strings.Contains(d.Reason, "wafv2-acl-arn") {
		t.Errorf("azure waf reason must not describe the AWS annotation, got %q", d.Reason)
	}
}

// The attach does NOT depend on ArgoCD being published. The gateway filters everything it serves
// from the moment the policy is bound, and ArgoCD's own exposure is blocked on a certificate
// problem (#1825) that has nothing to do with the WAF. Reporting "unattached" here would tell an
// operator their WAF is off when it is inspecting every request.
func TestInfraServiceDecisions_AzureWAFDoesNotDependOnTheArgoCDURL(t *testing.T) {
	decisions := InfraServiceDecisions(azureGatewayFacts())
	if url := decisionFor(t, decisions, "argocd-url"); url.Status == infraStatusInstalled {
		t.Fatalf("azure has no managed ArgoCD URL yet; this test's premise is gone: %+v", url)
	}
	if waf := decisionFor(t, decisions, "waf"); waf.Status != infraStatusInstalled {
		t.Errorf("azure waf must be attached regardless of the ArgoCD URL, got %s (%s)", waf.Status, waf.Reason)
	}
}

// The pre-lane state, still reachable by declining the gateway: the policy is built, billed, and
// bound to nothing. Recording it as "installed" would be the exact lie this decision exists for.
func TestInfraServiceDecisions_AzureWAFBuiltWithNoGateway(t *testing.T) {
	f := azureGatewayFacts()
	f.AzureAppGatewayName = ""
	f.AzureIngressClient = ""
	d := decisionFor(t, InfraServiceDecisions(f), "waf")
	if d.Status != infraStatusSkipped {
		t.Fatalf("azure waf (policy, no gateway): want skipped, got %s (%s)", d.Status, d.Reason)
	}
	if !strings.Contains(strings.ToLower(d.Reason), "no application gateway") {
		t.Errorf("azure waf skip reason should say there is no gateway to bind to, got %q", d.Reason)
	}
	if !strings.Contains(strings.ToLower(d.Reason), "inspects nothing") {
		t.Errorf("azure waf skip reason should say the policy inspects nothing, got %q", d.Reason)
	}
}

// A cloud with an ingress controller but no ArgoCD URL must not fall back to the shared "no
// managed ingress on this cloud yet" line — that stopped being true when AGIC landed, and it
// would send an operator looking for an ingress controller they already have.
func TestArgocdURLDecision_AzureNamesTheCertificateAsTheBlocker(t *testing.T) {
	d := decisionFor(t, InfraServiceDecisions(azureGatewayFacts()), "argocd-url")
	if d.Status != infraStatusSkipped {
		t.Fatalf("azure argocd-url: want skipped (no TLS certificate), got %s (%s)", d.Status, d.Reason)
	}
	if d.Reason == argocdURLNoIngressReason {
		t.Errorf("azure argocd-url must not claim there is no ingress on this cloud — AGIC is installed. Got the shared default: %q", d.Reason)
	}
	if !strings.Contains(strings.ToLower(d.Reason), "certificate") {
		t.Errorf("azure argocd-url skip reason should name the missing TLS certificate, got %q", d.Reason)
	}
}

// TestInfraServiceDecisions_WebhookCAMarkerWithoutDNS — the full decision record for an AI
// Workloads project with no domain (#4990): cert-manager is recorded INSTALLED and issuer-free on
// every cloud, while external-dns still honestly records its skip. The console shows this list,
// so a marker that installed cert-manager but recorded it as skipped would send the operator
// looking for a missing controller that is in fact running.
func TestInfraServiceDecisions_WebhookCAMarkerWithoutDNS(t *testing.T) {
	for _, provider := range []string{"aws", "gcp", "azure", "alibaba", "hetzner"} {
		f := &InfraFacts{Provider: provider, WebhookCAConsumers: []string{"kserve"}}
		decisions := InfraServiceDecisions(f)
		assertAllReasonsNonEmpty(t, decisions)

		cm := decisionFor(t, decisions, "cert-manager")
		if cm.Status != infraStatusInstalled {
			t.Errorf("%s cert-manager: want installed for the kserve webhook CA, got %s (%s)", provider, cm.Status, cm.Reason)
		}
		if !strings.Contains(cm.Reason, "NO ClusterIssuer") || !strings.Contains(cm.Reason, "kserve") {
			t.Errorf("%s cert-manager reason must say it is issuer-free and name kserve, got %q", provider, cm.Reason)
		}
		if d := decisionFor(t, decisions, "external-dns"); d.Status != infraStatusSkipped {
			t.Errorf("%s external-dns: the marker must not turn DNS on, got %s", provider, d.Status)
		}
	}
}
