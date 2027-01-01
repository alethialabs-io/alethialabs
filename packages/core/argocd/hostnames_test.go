// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// hetznerIssuingFacts are Hetzner facts on which the issuer opens through a public service alone.
func hetznerIssuingFacts() *InfraFacts {
	return &InfraFacts{Provider: "hetzner", DNSEnabled: true, DomainName: "example.com", DNSCredentialPresent: true, PublicIngressCount: 1}
}

// TestIngressClusterIssuerMatchesTheIssuer pins the issuer name the app renderer writes onto public
// Ingresses to the ClusterIssuer this package creates (the renderer cannot import this package).
func TestIngressClusterIssuerMatchesTheIssuer(t *testing.T) {
	if manifests.IngressClusterIssuer != CertManagerIssuerName {
		t.Fatalf("manifests.IngressClusterIssuer = %q, CertManagerIssuerName = %q", manifests.IngressClusterIssuer, CertManagerIssuerName)
	}
}

// TestPlatformTraefikEnabled checks the platform Traefik's gate: Hetzner always, Azure only without
// an Application Gateway, nowhere else.
func TestPlatformTraefikEnabled(t *testing.T) {
	cases := []struct {
		f    InfraFacts
		want bool
	}{
		{InfraFacts{Provider: "hetzner"}, true},
		{InfraFacts{Provider: "azure"}, true},
		{InfraFacts{Provider: "azure", AzureAppGatewayName: "agw"}, false},
		{InfraFacts{Provider: "aws"}, false},
		{InfraFacts{Provider: "gcp"}, false},
		{InfraFacts{Provider: "alibaba"}, false},
		{InfraFacts{}, false},
	}
	for _, c := range cases {
		if got := c.f.PlatformTraefikEnabled(); got != c.want {
			t.Errorf("%s (agw %q): %v, want %v", c.f.Provider, c.f.AzureAppGatewayName, got, c.want)
		}
	}
}

// TestCertManagerIssuer_PublicServiceOpensIt checks design item 5: a public service opens the
// issuer on Azure and Hetzner with the managed-certificate switch off, still requiring DNS, a domain
// and a solver; on AWS and GCP only the switch opens it.
func TestCertManagerIssuer_PublicServiceOpensIt(t *testing.T) {
	azure := func() *InfraFacts {
		return &InfraFacts{Provider: "azure", DNSEnabled: true, DomainName: "example.com", PublicIngressCount: 1,
			AzureExternalDNSClient: "c", AzureResourceGroup: "rg", AzureSubscriptionID: "s", AzureTenantID: "t"}
	}
	if !hetznerIssuingFacts().CertManagerIssuerEnabled() {
		t.Error("hetzner: a public service with DNS, a domain and the token must open the issuer")
	}
	if !azure().CertManagerIssuerEnabled() {
		t.Error("azure: a public service with DNS, a domain and the identity must open the issuer")
	}
	for name, mutate := range map[string]func(*InfraFacts){
		"no public service": func(f *InfraFacts) { f.PublicIngressCount = 0 },
		"DNS off":           func(f *InfraFacts) { f.DNSEnabled = false },
		"no domain":         func(f *InfraFacts) { f.DomainName = "" },
		"no token":          func(f *InfraFacts) { f.DNSCredentialPresent = false },
		"cloudflare zone":   func(f *InfraFacts) { f.DNSConnector = "cloudflare" },
	} {
		f := hetznerIssuingFacts()
		mutate(f)
		if f.CertManagerIssuerEnabled() {
			t.Errorf("hetzner, %s: the issuer must stay closed", name)
		}
	}
	aws := &InfraFacts{Provider: "aws", DNSEnabled: true, DomainName: "example.com", PublicIngressCount: 3, IRSAExternalDNSArn: "arn"}
	if aws.CertManagerIssuerEnabled() {
		t.Error("aws: public services are served with the ACM certificate; only the switch opens the issuer")
	}
	aws.ManagedCertificate = true
	if !aws.CertManagerIssuerEnabled() {
		t.Error("aws: the managed-certificate switch must still open the issuer")
	}
}

// TestBuildFromOutputs_PublicIngressCount checks that the facts count public services with the
// renderer's own rule: an unset switch is public exactly when there is a domain.
func TestBuildFromOutputs_PublicIngressCount(t *testing.T) {
	off := false
	vc := cfg("hetzner")
	vc.DNS.DomainName = "example.com"
	vc.Services = []types.ProjectServiceConfig{
		{Name: "legacy", Source: types.ProjectServiceSource{Kind: "image", Image: "x:1"}},
		{Name: "private", Public: &off, Source: types.ProjectServiceSource{Kind: "image", Image: "x:1"}},
	}
	if got := BuildFromOutputs(map[string]interface{}{}, vc).PublicIngressCount; got != 1 {
		t.Errorf("with a domain: %d, want 1 (the legacy service)", got)
	}
	vc.DNS.DomainName = ""
	if got := BuildFromOutputs(map[string]interface{}{}, vc).PublicIngressCount; got != 0 {
		t.Errorf("without a domain: %d, want 0", got)
	}
}

// TestCertManagerIssuer_HetznerWebhookSolver pins the Hetzner ClusterIssuer's solver stanza: the
// webhook group and solver, and the token Secret the seeder writes.
func TestCertManagerIssuer_HetznerWebhookSolver(t *testing.T) {
	got, err := certManagerIssuerManifest(hetznerIssuingFacts())
	if err != nil {
		t.Fatal(err)
	}
	want := `      - dns01:
          webhook:
            groupName: acme.hetzner.com
            solverName: hetzner
            config:
              tokenSecretKeyRef:
                name: hetzner-secret
                key: api-token
        selector:
          dnsZones:
            - example.com`
	if !strings.Contains(got, want) {
		t.Fatalf("hetzner issuer solver drifted:\n%s", got)
	}
}

// TestCertManagerHetznerSeedFor checks the webhook token seed: written only with the webhook,
// refused empty, into the key the issuer names.
func TestCertManagerHetznerSeedFor(t *testing.T) {
	seed, err := CertManagerHetznerSeedFor(hetznerIssuingFacts(), "tok")
	if err != nil || seed.SecretName != "hetzner-secret" || seed.Key != "api-token" || seed.Value != "tok" {
		t.Errorf("want hetzner-secret/api-token, got %+v (%v)", seed, err)
	}
	if _, err := CertManagerHetznerSeedFor(hetznerIssuingFacts(), ""); err == nil {
		t.Error("an empty token must be refused, not written")
	}
	closed := hetznerIssuingFacts()
	closed.PublicIngressCount = 0
	if seed, err := CertManagerHetznerSeedFor(closed, "tok"); err != nil || seed.Needed() {
		t.Errorf("no webhook, no seed: got %+v (%v)", seed, err)
	}
	if seed, err := CertManagerHetznerSeedFor(&InfraFacts{Provider: "aws"}, "tok"); err != nil || seed.Needed() {
		t.Errorf("aws: no seed, got %+v (%v)", seed, err)
	}
	m := namespacedSecretManifest(certManagerNamespace, certManagerHetznerTokenSecret, certManagerHetznerTokenKey, "tok")
	if !strings.Contains(m, "namespace: cert-manager") || !strings.Contains(m, "api-token: dG9r") {
		t.Errorf("the seed must land in cert-manager, base64-encoded:\n%s", m)
	}
}

// TestRender_PlatformTraefik checks the Traefik Application renders exactly where its gate says,
// with the class, provider and CRD settings that keep it out of a customer's own Traefik.
func TestRender_PlatformTraefik(t *testing.T) {
	for _, tc := range []struct {
		name  string
		facts *InfraFacts
		want  bool
	}{
		{"hetzner", &InfraFacts{Provider: "hetzner"}, true},
		{"azure without a gateway", &InfraFacts{Provider: "azure"}, true},
		{"azure with a gateway", azureGatewayFacts(), false},
		{"aws", &InfraFacts{Provider: "aws", KarpenterRoleArn: testKarpenterRoleArn}, false},
		{"gcp", &InfraFacts{Provider: "gcp"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := renderAll(t, tc.facts)["traefik.yaml"]
			if ok != tc.want {
				t.Fatalf("traefik.yaml rendered = %v, want %v", ok, tc.want)
			}
			if !ok {
				return
			}
			for _, w := range []string{
				"name: alethia-ingress", "namespace: alethia-ingress", `targetRevision: "42.4.0"`, "skipCrds: true",
				"name: alethia-traefik", "isDefaultClass: false", "ingressClass: alethia-traefik",
				"publishedService:\n              enabled: true", "kubernetesCRD:\n            enabled: false",
				"api: null", "type: LoadBalancer",
			} {
				if !strings.Contains(got, w) {
					t.Errorf("traefik.yaml is missing %q:\n%s", w, got)
				}
			}
		})
	}
}

// TestPlatformTraefikGateMatchesTemplate pins traefik.yaml's gate to the one Go predicate.
func TestPlatformTraefikGateMatchesTemplate(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(templatesDir(t), "traefik.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	gate := regexp.MustCompile(`\{\{-?\s*if\s+([^}]*?)\s*-?\}\}`).FindSubmatch(b)
	if gate == nil || strings.TrimSpace(string(gate[1])) != ".PlatformTraefikEnabled" {
		t.Fatalf("traefik.yaml must gate on .PlatformTraefikEnabled, got %q", gate)
	}
}

// TestRender_HetznerWebhookApplication checks the webhook Application renders with the Hetzner
// issuer and not otherwise — not for a webhook-CA-only cert-manager, not on another cloud.
func TestRender_HetznerWebhookApplication(t *testing.T) {
	got := renderAll(t, hetznerIssuingFacts())["cert-manager.yaml"]
	for _, w := range []string{"name: cert-manager-webhook-hetzner", "repoURL: https://charts.hetzner.cloud",
		`targetRevision: "0.10.0"`, "groupName: acme.hetzner.com", "serviceAccountName: cert-manager"} {
		if !strings.Contains(got, w) {
			t.Errorf("cert-manager.yaml is missing %q:\n%s", w, got)
		}
	}
	if strings.Contains(got, "role-arn") || strings.Contains(got, "client-id") || strings.Contains(got, "gcp-service-account") {
		t.Errorf("hetzner has no cloud identity; no annotation may render:\n%s", got)
	}
	caOnly := renderAll(t, &InfraFacts{Provider: "hetzner", WebhookCAConsumers: []string{"scylla-operator"}})["cert-manager.yaml"]
	if !strings.Contains(caOnly, "name: cert-manager\n") || strings.Contains(caOnly, "cert-manager-webhook-hetzner") {
		t.Errorf("a webhook-CA-only install gets the controller and no Hetzner webhook:\n%s", caOnly)
	}
	aws := renderAll(t, &InfraFacts{Provider: "aws", DNSEnabled: true, DomainName: "example.com", ManagedCertificate: true, IRSAExternalDNSArn: "arn", KarpenterRoleArn: testKarpenterRoleArn})["cert-manager.yaml"]
	if strings.Contains(aws, "cert-manager-webhook-hetzner") {
		t.Error("the Hetzner webhook must not render on aws")
	}
}

// TestDecisions_Hostnames checks the records #10685 adds and changes: the Traefik and webhook
// records appear only when they render, Hetzner's ingress is the platform Traefik, Azure without a
// gateway points at it, and Hetzner's cert-manager skip is a token to connect, not a product gap.
func TestDecisions_Hostnames(t *testing.T) {
	hz := InfraServiceDecisions(hetznerIssuingFacts())
	if d := decisionFor(t, hz, "ingress"); d.Status != infraStatusInstalled || !strings.Contains(d.Reason, "Traefik") {
		t.Errorf("hetzner ingress: want installed Traefik, got %s (%s)", d.Status, d.Reason)
	}
	for _, s := range []string{"ingress-traefik", "cert-manager-hetzner-webhook"} {
		if d := decisionFor(t, hz, s); d.Status != infraStatusInstalled {
			t.Errorf("hetzner %s: want installed, got %s", s, d.Status)
		}
	}
	if d := decisionFor(t, hz, "cert-manager"); d.Status != infraStatusInstalled || !strings.Contains(d.Reason, "webhook") {
		t.Errorf("hetzner cert-manager: want installed via the webhook, got %s (%s)", d.Status, d.Reason)
	}

	noToken := hetznerIssuingFacts()
	noToken.DNSCredentialPresent = false
	cm := decisionFor(t, InfraServiceDecisions(noToken), "cert-manager")
	if cm.Status != infraStatusSkipped || !strings.Contains(cm.Reason, "Hetzner Cloud API token") || strings.Contains(cm.Reason, "ships no Hetzner") {
		t.Errorf("hetzner without the token: want a connect-the-token skip, got %s (%s)", cm.Status, cm.Reason)
	}

	az := InfraServiceDecisions(&InfraFacts{Provider: "azure"})
	if d := decisionFor(t, az, "ingress"); d.Status != infraStatusSkipped || !strings.Contains(d.Reason, "alethia-traefik") {
		t.Errorf("azure without a gateway: ingress should point at the platform Traefik, got %s (%s)", d.Status, d.Reason)
	}
	if d := decisionFor(t, az, "ingress-traefik"); d.Status != infraStatusInstalled {
		t.Errorf("azure without a gateway: ingress-traefik should be installed, got %s", d.Status)
	}
	for _, s := range []string{"ingress-traefik", "cert-manager-hetzner-webhook"} {
		for _, f := range []*InfraFacts{azureGatewayFacts(), {Provider: "aws"}, {Provider: "gcp"}} {
			for _, d := range InfraServiceDecisions(f) {
				if d.Service == s {
					t.Errorf("%s: %s must not be recorded", f.Provider, s)
				}
			}
		}
	}
}
