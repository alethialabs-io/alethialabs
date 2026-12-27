// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// templatesDir resolves the repo's ArgoCD templates from the package dir.
func templatesDir(t *testing.T) string {
	t.Helper()
	// packages/core/argocd → repo root is three levels up.
	dir := filepath.Join("..", "..", "..", "infra", "templates", "argocd")
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("templates dir not found at %s: %v", dir, err)
	}
	return dir
}

func cfg(provider string) *types.ProjectConfig {
	vc := &types.ProjectConfig{
		ProjectName:      "demo",
		EnvironmentStage: "development",
		Region:           "us-east-1",
		Provider:         types.CloudProvider(provider),
		CloudAccountID:   "acct-123",
	}
	vc.DNS.Enabled = true
	vc.DNS.DomainName = "demo.example.com"
	vc.DNS.ZoneID = "zone-1"
	vc.Repositories.AppsDestinationRepo = "https://github.com/acme/manifests"
	vc.Cluster.ProviderConfig = map[string]any{"enable_karpenter": true}
	return vc
}

func TestBuildFromOutputs_PerCloudCluster(t *testing.T) {
	aws := BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":              "eks-demo",
		"eks_irsa_external_dns_arn":     "arn:aws:iam::acct-123:role/x",
		"eks_irsa_external_secrets_arn": "arn:aws:iam::acct-123:role/eso",
		"gke_cluster_name":              "SHOULD-BE-IGNORED",
	}, cfg("aws"))
	if aws.ClusterName != "eks-demo" || aws.Provider != "aws" {
		t.Errorf("aws facts wrong: %+v", aws)
	}
	if aws.IRSAExternalSecretsArn != "arn:aws:iam::acct-123:role/eso" {
		t.Errorf("aws external-secrets IRSA fact wrong: %+v", aws)
	}
	if aws.DNSProvider() != "aws" {
		t.Errorf("aws DNSProvider = %q", aws.DNSProvider())
	}

	gcp := BuildFromOutputs(map[string]interface{}{
		"gke_cluster_name":                 "gke-demo",
		"external_dns_service_account":     "extdns@proj.iam.gserviceaccount.com",
		"external_secrets_service_account": "extsec@proj.iam.gserviceaccount.com",
	}, cfg("gcp"))
	if gcp.ClusterName != "gke-demo" || gcp.GCPExternalDNSSA == "" {
		t.Errorf("gcp facts wrong: %+v", gcp)
	}
	if gcp.GCPExternalSecretsSA != "extsec@proj.iam.gserviceaccount.com" {
		t.Errorf("gcp external-secrets GSA fact wrong: %+v", gcp)
	}
	if gcp.DNSProvider() != "google" {
		t.Errorf("gcp DNSProvider = %q, want google", gcp.DNSProvider())
	}

	az := BuildFromOutputs(map[string]interface{}{
		"aks_cluster_name":           "aks-demo",
		"external_dns_client_id":     "client-guid",
		"external_secrets_client_id": "extsec-guid",
		"key_vault_uri":              "https://demo-kv.vault.azure.net/",
		// The addressing half external-dns cannot work without. All three are emitted
		// UNCONDITIONALLY by infra/templates/project/azure/outputs.tf, so a fixture without
		// them was never a shape a real deploy produces — it only looked like one (#2868).
		"resource_group_name":   "rg-alethia-demo",
		"azure_subscription_id": "00000000-0000-0000-0000-0000000000aa",
		"azure_tenant_id":       "00000000-0000-0000-0000-0000000000bb",
	}, cfg("azure"))
	if az.ClusterName != "aks-demo" || az.AzureExternalDNSClient == "" {
		t.Errorf("azure facts wrong: %+v", az)
	}
	if az.AzureExternalSecretsClient != "extsec-guid" || az.AzureKeyVaultURI != "https://demo-kv.vault.azure.net/" {
		t.Errorf("azure external-secrets facts wrong: %+v", az)
	}
	if az.DNSProvider() != "azure" {
		t.Errorf("azure DNSProvider = %q, want azure", az.DNSProvider())
	}

	ali := BuildFromOutputs(map[string]interface{}{
		"ack_cluster_name":              "ack-demo",
		"eks_cluster_name":              "SHOULD-BE-IGNORED",
		"vpc_id":                        "vpc-ali",
		"external_secrets_ram_role_arn": "acs:ram::123:role/eso",
	}, cfg("alibaba"))
	if ali.ClusterName != "ack-demo" || ali.VPCID != "vpc-ali" {
		t.Errorf("alibaba facts wrong: %+v", ali)
	}
	if ali.AlibabaExternalSecretsRoleArn != "acs:ram::123:role/eso" {
		t.Errorf("alibaba external-secrets RRSA fact wrong: %+v", ali)
	}
	if ali.AWSAccountID != "" {
		t.Errorf("alibaba must not populate the AWS identity block: %+v", ali)
	}
	if ali.DNSProvider() != "" {
		t.Errorf("alibaba DNSProvider = %q, want honest skip until RRSA lands", ali.DNSProvider())
	}

	hz := BuildFromOutputs(map[string]interface{}{
		"talos_cluster_name": "talos-demo",
		"eks_cluster_name":   "SHOULD-BE-IGNORED",
	}, cfg("hetzner"))
	if hz.ClusterName != "talos-demo" {
		t.Errorf("hetzner facts wrong: %+v", hz)
	}
	if hz.DNSProvider() != "" {
		t.Errorf("hetzner DNSProvider = %q, want honest skip until the webhook lands", hz.DNSProvider())
	}
}

// A DNS connector (cloudflare) overrides the cloud-native backend; until the
// connector-aware branch renders it, external-dns must skip rather than deploy the
// native provider that would fight cloudflare-managed records.
func TestDNSProviderConnectorOverride(t *testing.T) {
	vc := cfg("aws")
	vc.DNS.Provider = "cloudflare"
	f := BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo"}, vc)
	if f.DNSProvider() != "" {
		t.Errorf("cloudflare connector should skip native external-dns, got %q", f.DNSProvider())
	}

	native := cfg("aws")
	native.DNS.Provider = "native"
	nf := BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo"}, native)
	if nf.DNSProvider() != "aws" {
		t.Errorf("explicit native connector should keep the cloud backend, got %q", nf.DNSProvider())
	}
}

func renderAll(t *testing.T, facts *InfraFacts) map[string]string {
	t.Helper()
	out, err := RenderApplications(templatesDir(t), facts)
	if err != nil {
		t.Fatalf("RenderApplications: %v", err)
	}
	files := map[string]string{}
	entries, _ := os.ReadDir(out)
	for _, e := range entries {
		b, _ := os.ReadFile(filepath.Join(out, e.Name()))
		files[e.Name()] = string(b)
	}
	return files
}

func TestRender_AWSUnchanged(t *testing.T) {
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":  "eks-demo",
		"karpenter_sa_role": testKarpenterRoleArn,
	}, cfg("aws")))
	dns := files["external-dns.yaml"]
	if !strings.Contains(dns, "provider: aws") {
		t.Errorf("aws external-dns should use provider: aws:\n%s", dns)
	}
	if !strings.Contains(dns, "eks.amazonaws.com/role-arn") {
		t.Errorf("aws external-dns should carry the IRSA annotation")
	}
	// AWS-only apps still render.
	if _, ok := files["aws-load-balancer-controller.yaml"]; !ok {
		t.Errorf("ALB controller should render on AWS")
	}
	if _, ok := files["storage-class-gp3.yaml"]; !ok {
		t.Errorf("gp3 storage class should render on AWS")
	}
	if _, ok := files["karpenter.yaml"]; !ok {
		t.Errorf("karpenter should render on AWS (enable_karpenter=true)")
	}
}

// The apps-overlays ApplicationSet (decoupled env-model, #838) renders one Application per
// overlays/<env> directory in the apps repo — the enterprise-demo layout. It must carry the git
// directories generator over overlays/*, emit ArgoCD's own path placeholders LITERALLY (so ArgoCD,
// not Alethia, resolves them), run under the "apps" AppProject, and propagate the sweep labels.
func TestRender_AppsOverlaysApplicationSet(t *testing.T) {
	vc := cfg("aws")
	vc.Repositories.AppsDestinationRepo = "https://github.com/acme/demo"
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn}, vc))

	as, ok := files["user-apps-overlays.yaml"]
	if !ok {
		t.Fatalf("apps-overlays ApplicationSet should render when AppsDestinationRepo is set")
	}
	for _, want := range []string{
		"kind: ApplicationSet",
		"repoURL: https://github.com/acme/demo",
		"path: overlays/*",
		"name: 'apps-{{ .path.basename }}'", // literal ArgoCD placeholder, not Alethia-resolved
		"path: '{{ .path.path }}'",
		"project: apps",
		"CreateNamespace=true",
	} {
		if !strings.Contains(as, want) {
			t.Errorf("apps-overlays ApplicationSet missing %q:\n%s", want, as)
		}
	}
	// The ArgoCD path placeholders must NOT have been resolved by Alethia's Go template.
	if strings.Contains(as, "<no value>") || strings.Contains(as, "apps-eks-demo") {
		t.Errorf("ArgoCD path placeholders were wrongly resolved at Alethia render time:\n%s", as)
	}

	// Flat / no apps repo → the ApplicationSet is gated out entirely (no empty Application deployed).
	noRepo := cfg("aws")
	noRepo.Repositories.AppsDestinationRepo = ""
	flat := renderAll(t, BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn}, noRepo))
	if _, present := flat["user-apps-overlays.yaml"]; present {
		t.Errorf("apps-overlays ApplicationSet must not render without an apps repo")
	}
}

// A `dedicated` environment that names an apps_path delivers THAT path, and the discovery
// ApplicationSet is not rendered at all.
//
// Both halves matter and they are one behaviour. The glob is anchored at the repo root, so a Fabric
// whose shared tiers place overlays out of the same repo adopted their manifests too — ArgoCD then
// reported "Deployment/adservice is part of applications argocd/app-<project>-<ns> and apps-<ns>",
// with both Applications self-healing, and the shared tiers stuck OutOfSync/Missing. An explicit
// path wins over a glob.
func TestRender_AppsPathOnDedicatedReplacesDiscovery(t *testing.T) {
	vc := cfg("aws")
	vc.Repositories.AppsDestinationRepo = "https://github.com/acme/demo"
	vc.Repositories.AppsPath = "examples/online-boutique/overlays/prod"
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn}, vc))

	apps, ok := files["user-apps.yaml"]
	if !ok {
		t.Fatalf("root apps Application should still render")
	}
	if !strings.Contains(apps, "path: examples/online-boutique/overlays/prod") {
		t.Errorf("root Application must deliver the declared apps_path:\n%s", apps)
	}
	if strings.Contains(apps, "path: .\n") {
		t.Errorf("root Application still pinned to the repo root despite an apps_path:\n%s", apps)
	}
	if _, present := files["user-apps-overlays.yaml"]; present {
		t.Errorf("the discovery ApplicationSet must NOT render once apps_path is declared — it is " +
			"what collides with the shared tiers' own placement Applications")
	}
}

// The compatibility claim, asserted rather than reasoned about: an environment that declares no
// apps_path renders EXACTLY what it rendered before the field existed — root `.` plus the glob.
// Every project today is in this case, so this is the test that says the change moves nobody.
func TestRender_NoAppsPathIsUnchanged(t *testing.T) {
	vc := cfg("aws")
	vc.Repositories.AppsDestinationRepo = "https://github.com/acme/demo"
	vc.Repositories.AppsPath = ""
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn}, vc))

	apps, ok := files["user-apps.yaml"]
	if !ok {
		t.Fatalf("root apps Application should render")
	}
	if !strings.Contains(apps, "path: .") {
		t.Errorf("with no apps_path the root Application must still deliver the repo root:\n%s", apps)
	}
	as, ok := files["user-apps-overlays.yaml"]
	if !ok {
		t.Fatalf("with no apps_path the discovery ApplicationSet must still render")
	}
	if !strings.Contains(as, "path: overlays/*") {
		t.Errorf("discovery generator changed shape:\n%s", as)
	}
}

func TestRender_GCPWorkloadIdentity(t *testing.T) {
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"gke_cluster_name":             "gke-demo",
		"external_dns_service_account": "extdns@proj.iam.gserviceaccount.com",
	}, cfg("gcp")))
	dns := files["external-dns.yaml"]
	if !strings.Contains(dns, "provider: google") {
		t.Errorf("gcp external-dns should use provider: google:\n%s", dns)
	}
	if !strings.Contains(dns, "iam.gke.io/gcp-service-account: extdns@proj.iam.gserviceaccount.com") {
		t.Errorf("gcp external-dns should carry the Workload Identity annotation:\n%s", dns)
	}
	// AWS-only apps are skipped (rendered empty → not written).
	for _, awsOnly := range []string{"aws-load-balancer-controller.yaml", "storage-class-gp3.yaml", "karpenter.yaml"} {
		if _, ok := files[awsOnly]; ok {
			t.Errorf("%s must NOT render on GCP", awsOnly)
		}
	}
}

func TestRender_AzureFederatedIdentity(t *testing.T) {
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"aks_cluster_name":       "aks-demo",
		"external_dns_client_id": "client-guid",
		"resource_group_name":    "rg-alethia-demo",
		"azure_subscription_id":  "00000000-0000-0000-0000-0000000000aa",
		"azure_tenant_id":        "00000000-0000-0000-0000-0000000000bb",
	}, cfg("azure")))
	dns := files["external-dns.yaml"]
	if !strings.Contains(dns, "provider: azure") {
		t.Errorf("azure external-dns should use provider: azure:\n%s", dns)
	}
	if !strings.Contains(dns, "azure.workload.identity/client-id: client-guid") {
		t.Errorf("azure external-dns should carry the workload-identity client id:\n%s", dns)
	}
	if !strings.Contains(dns, "azure.workload.identity/use") {
		t.Errorf("azure external-dns pod should opt into workload identity")
	}
	// The identity half above is what SHIPPED, and it was not enough: the provider reads
	// /etc/kubernetes/azure.json unconditionally, so without this mount the pod
	// CrashLoopBackOffs on file-not-found while the Application still reports Synced (#2868).
	// Asserted on the mount path specifically — that is the default --azure-config-file, and
	// mounting anywhere else would render, sync, and fail identically.
	if !strings.Contains(dns, "secretName: external-dns-azure") {
		t.Errorf("azure external-dns must mount the seeded azure.json secret:\n%s", dns)
	}
	if !strings.Contains(dns, "mountPath: /etc/kubernetes") {
		t.Errorf("azure external-dns must mount azure.json at the default --azure-config-file path:\n%s", dns)
	}
	// Parity in the other direction: the mount is azure-only. Rendered from the same
	// template, so a stray `extraVolumes` outside the azure branch would reach every cloud
	// and mount a Secret the deploy path never seeds there.
	for name, otherFacts := range map[string]*InfraFacts{
		"aws": BuildFromOutputs(map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn}, cfg("aws")),
		"gcp": BuildFromOutputs(map[string]interface{}{
			"gke_cluster_name":             "gke-demo",
			"external_dns_service_account": "extdns@proj.iam.gserviceaccount.com",
		}, cfg("gcp")),
	} {
		other := renderAll(t, otherFacts)["external-dns.yaml"]
		if other == "" {
			t.Fatalf("%s external-dns did not render at all — the negative check below would pass vacuously", name)
		}
		if strings.Contains(other, "external-dns-azure") {
			t.Errorf("%s external-dns must not mount the azure config secret:\n%s", name, other)
		}
	}
	if _, ok := files["aws-load-balancer-controller.yaml"]; ok {
		t.Errorf("ALB controller must NOT render on Azure")
	}
}

// assertNoExternalDNS asserts the external-dns app was skipped entirely.
func assertNoExternalDNS(t *testing.T, files map[string]string, why string) {
	t.Helper()
	if body, ok := files["external-dns.yaml"]; ok {
		t.Errorf("external-dns must NOT render (%s):\n%s", why, body)
	}
}

func TestRender_DNSDisabledSkipsExternalDNS(t *testing.T) {
	vc := cfg("aws")
	vc.DNS.Enabled = false
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":  "eks-demo",
		"karpenter_sa_role": testKarpenterRoleArn,
	}, vc))
	assertNoExternalDNS(t, files, "DNS disabled")

	noDomain := cfg("aws")
	noDomain.DNS.DomainName = ""
	files = renderAll(t, BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":  "eks-demo",
		"karpenter_sa_role": testKarpenterRoleArn,
	}, noDomain))
	assertNoExternalDNS(t, files, "no domain")
}

// Without its api_token credential the cloudflare connector must skip (fail-closed);
// with it, external-dns renders provider cloudflare + the token env and NO cloud
// identity annotation (the connector needs no IRSA/WI).
func TestRender_CloudflareConnector(t *testing.T) {
	vc := cfg("aws")
	vc.DNS.Provider = "cloudflare"
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":  "eks-demo",
		"karpenter_sa_role": testKarpenterRoleArn,
	}, vc))
	assertNoExternalDNS(t, files, "cloudflare connector without a credential")

	vc.ConnectorCredentials = []types.ConnectorCredential{{
		Category: "dns", Slug: "cloudflare",
		Credentials: map[string]string{"api_token": "cf-tok"},
	}}
	files = renderAll(t, BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":  "eks-demo",
		"karpenter_sa_role": testKarpenterRoleArn,
	}, vc))
	dns, ok := files["external-dns.yaml"]
	if !ok {
		t.Fatalf("external-dns should render with the cloudflare credential present")
	}
	if !strings.Contains(dns, "provider: cloudflare") {
		t.Errorf("expected provider: cloudflare:\n%s", dns)
	}
	if !strings.Contains(dns, "CF_API_TOKEN") || !strings.Contains(dns, "external-dns-cloudflare") {
		t.Errorf("expected the CF_API_TOKEN secret env wiring:\n%s", dns)
	}
	if strings.Contains(dns, "eks.amazonaws.com/role-arn") {
		t.Errorf("cloudflare-backed external-dns must not carry the IRSA annotation:\n%s", dns)
	}
	if strings.Contains(dns, "cf-tok") {
		t.Errorf("the token itself must NEVER appear in a rendered manifest:\n%s", dns)
	}
}

// Hetzner renders the official webhook sidecar when the Cloud API token is present.
func TestRender_HetznerWebhookExternalDNS(t *testing.T) {
	t.Setenv("HCLOUD_TOKEN", "hz-tok")
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"talos_cluster_name": "talos-demo",
	}, cfg("hetzner")))
	dns, ok := files["external-dns.yaml"]
	if !ok {
		t.Fatalf("external-dns should render on hetzner with HCLOUD_TOKEN present")
	}
	for _, want := range []string{
		"name: webhook",
		"docker.io/hetzner/external-dns-hetzner-webhook",
		"HETZNER_TOKEN",
		"external-dns-hetzner",
	} {
		if !strings.Contains(dns, want) {
			t.Errorf("hetzner webhook render missing %q:\n%s", want, dns)
		}
	}
	if strings.Contains(dns, "hz-tok") {
		t.Errorf("the token itself must NEVER appear in a rendered manifest:\n%s", dns)
	}
}

func TestRender_Hetzner(t *testing.T) {
	t.Setenv("HCLOUD_TOKEN", "") // no Cloud API token → the webhook backend must skip
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"talos_cluster_name": "talos-demo",
	}, cfg("hetzner")))
	assertNoExternalDNS(t, files, "no Cloud API token for the hetzner webhook")
	for _, awsOnly := range []string{"aws-load-balancer-controller.yaml", "storage-class-gp3.yaml", "karpenter.yaml"} {
		if _, ok := files[awsOnly]; ok {
			t.Errorf("%s must NOT render on Hetzner", awsOnly)
		}
	}
	// The cloud-agnostic operator still ships, but NEVER a cloud secret store — Hetzner
	// has no cloud secret manager; the Vault connector is the supported path.
	eso, ok := files["external-secrets-operator.yaml"]
	if !ok {
		t.Fatalf("external-secrets operator should render on Hetzner")
	}
	if strings.Contains(eso, "ClusterSecretStore") || strings.Contains(eso, "secretstore-") {
		t.Errorf("no ClusterSecretStore may render on Hetzner:\n%s", eso)
	}
	if _, ok := files["metrics-server.yaml"]; !ok {
		t.Errorf("metrics-server should render on Hetzner — bare Talos ships none")
	}
}

// TestRender_MetricsServerPerCloud pins the #1722 gate: metrics-server renders ONLY on
// the clouds whose managed control plane does not already ship one.
//
// It used to render everywhere, which on GKE produced two Deployments in kube-system,
// an ArgoCD app that could never reach Synced, and — because the cloud's addon-manager
// and Helm fought over the cluster-scoped objects — NO v1beta1.metrics.k8s.io APIService
// at all, i.e. a broken Metrics API on a cluster where it had worked out of the box.
//
// The negative half is the half that matters: asserting only that it renders on aws
// would have passed happily throughout the entire bug.
func TestRender_MetricsServerPerCloud(t *testing.T) {
	// Minimal per-cloud outputs — just enough for BuildFromOutputs to set Provider and
	// the cluster name every template reads.
	outputs := map[string]map[string]interface{}{
		"aws":     {"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn},
		"gcp":     {"gke_cluster_name": "gke-demo"},
		"azure":   {"aks_cluster_name": "aks-demo"},
		"alibaba": {"ack_cluster_name": "ack-demo"},
		"hetzner": {"talos_cluster_name": "talos-demo"},
	}
	// want=true  → the cloud ships no metrics-server, so Alethia must install one.
	// want=false → the cloud already ships one in kube-system; a second is the collision.
	for _, tc := range []struct {
		provider string
		want     bool
		why      string
	}{
		{"aws", true, "EKS does not deploy metrics-server by default"},
		{"hetzner", true, "bare Talos ships no metrics-server"},
		{"civo", true, "a Civo cluster created with no marketplace applications ships no metrics-server"},
		{"gcp", false, "GKE ships it as an addonmanager Reconcile-mode managed addon"},
		{"azure", false, "AKS ships an AKS-managed one with a VPA sidecar"},
		{"alibaba", false, "ACK ships it as a system component in kube-system"},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			files := renderAll(t, BuildFromOutputs(outputs[tc.provider], cfg(tc.provider)))
			_, got := files["metrics-server.yaml"]
			if got != tc.want {
				t.Errorf("metrics-server.yaml rendered=%v on %s, want %v — %s", got, tc.provider, tc.want, tc.why)
			}
		})
	}
}

func TestRender_Alibaba(t *testing.T) {
	// RRSA identity is now provisioned, but external-dns's alibabacloud provider does
	// not support RRSA upstream (external-dns#5019) → external-dns still skips honestly.
	files := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"ack_cluster_name":       "ack-demo",
		"rrsa_oidc_issuer_url":   "https://oidc.ack.example/issuer",
		"rrsa_oidc_provider_arn": "acs:ram::123:oidc-provider/ack-rrsa",
	}, cfg("alibaba")))
	assertNoExternalDNS(t, files, "external-dns alibabacloud has no RRSA support upstream")
	for _, awsOnly := range []string{"aws-load-balancer-controller.yaml", "storage-class-gp3.yaml", "karpenter.yaml"} {
		if _, ok := files[awsOnly]; ok {
			t.Errorf("%s must NOT render on Alibaba", awsOnly)
		}
	}
	eso, ok := files["external-secrets-operator.yaml"]
	if !ok {
		t.Fatalf("external-secrets operator should render on Alibaba")
	}
	// No external_secrets_ram_role_arn output in this render → the alibaba store must
	// stay fail-closed (the positive case lives in TestRender_ESOStoresPerCloud).
	if strings.Contains(eso, "ClusterSecretStore") {
		t.Errorf("no ClusterSecretStore may render on Alibaba without the RRSA role fact:\n%s", eso)
	}
}

// GCP/Azure follow the same honesty rule: no workload-identity output → external-dns
// would ship with an empty identity annotation and crash-loop, so it must skip.
func TestRender_MissingIdentitySkipsExternalDNS(t *testing.T) {
	gcp := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"gke_cluster_name": "gke-demo", // no external_dns_service_account output
	}, cfg("gcp")))
	assertNoExternalDNS(t, gcp, "gcp without a Workload Identity GSA")

	az := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"aks_cluster_name": "aks-demo", // no external_dns_client_id output
	}, cfg("azure")))
	assertNoExternalDNS(t, az, "azure without a workload-identity client id")
}

// Every managed cloud's ClusterSecretStore renders ONLY when its workload-identity fact
// is present (fail-closed, like external-dns) — and the raw identity value (an ARN /
// GSA email / client id, never a secret) lands on the operator's ServiceAccount
// annotation and the store spec. Without the identity the store must be absent while
// the cloud-agnostic operator chart still ships.
func TestRender_ESOStoresPerCloud(t *testing.T) {
	cases := []struct {
		provider     string
		withIdentity map[string]interface{}
		noIdentity   map[string]interface{}
		store        string
		want         []string
	}{
		{
			provider: "aws",
			withIdentity: map[string]interface{}{
				"eks_cluster_name":              "eks-demo",
				"karpenter_sa_role":             testKarpenterRoleArn,
				"eks_irsa_external_secrets_arn": "arn:aws:iam::acct-123:role/eks-demo-secrets-operator",
			},
			noIdentity: map[string]interface{}{"eks_cluster_name": "eks-demo", "karpenter_sa_role": testKarpenterRoleArn},
			store:      "secretstore-aws",
			want: []string{
				"eks.amazonaws.com/role-arn: arn:aws:iam::acct-123:role/eks-demo-secrets-operator",
				"service: SecretsManager",
				"region: us-east-1",
			},
		},
		{
			provider: "gcp",
			withIdentity: map[string]interface{}{
				"gke_cluster_name":                 "gke-demo",
				"gcp_project_id":                   "proj-1",
				"external_secrets_service_account": "extsec@proj-1.iam.gserviceaccount.com",
			},
			noIdentity: map[string]interface{}{"gke_cluster_name": "gke-demo", "gcp_project_id": "proj-1"},
			store:      "secretstore-gcp",
			want: []string{
				"iam.gke.io/gcp-service-account: extsec@proj-1.iam.gserviceaccount.com",
				"projectID: proj-1",
			},
		},
		{
			provider: "azure",
			withIdentity: map[string]interface{}{
				"aks_cluster_name":           "aks-demo",
				"azure_tenant_id":            "tenant-guid",
				"external_secrets_client_id": "extsec-client-guid",
				"key_vault_uri":              "https://demo-development-kv.vault.azure.net/",
			},
			noIdentity: map[string]interface{}{"aks_cluster_name": "aks-demo", "azure_tenant_id": "tenant-guid"},
			store:      "secretstore-azure",
			want: []string{
				"azure.workload.identity/client-id: extsec-client-guid",
				"azure.workload.identity/tenant-id: tenant-guid",
				`azure.workload.identity/use: "true"`,
				"authType: WorkloadIdentity",
				"vaultUrl: https://demo-development-kv.vault.azure.net/",
			},
		},
		{
			provider: "alibaba",
			withIdentity: map[string]interface{}{
				"ack_cluster_name":              "ack-demo",
				"rrsa_oidc_issuer_url":          "https://oidc.ack.example/issuer",
				"rrsa_oidc_provider_arn":        "acs:ram::123:oidc-provider/ack-rrsa-c1",
				"external_secrets_ram_role_arn": "acs:ram::123:role/demo-development-extsecrets",
			},
			noIdentity: map[string]interface{}{
				"ack_cluster_name":       "ack-demo",
				"rrsa_oidc_issuer_url":   "https://oidc.ack.example/issuer",
				"rrsa_oidc_provider_arn": "acs:ram::123:oidc-provider/ack-rrsa-c1",
			},
			store: "secretstore-alibaba",
			want: []string{
				"roleArn: acs:ram::123:role/demo-development-extsecrets",
				"oidcProviderArn: acs:ram::123:oidc-provider/ack-rrsa-c1",
				"oidcTokenFilePath: /var/run/secrets/tokens/oidc-token",
				"sessionName: external-secrets",
				"extraVolumes",
				`audience: "sts.aliyuncs.com"`,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.provider, func(t *testing.T) {
			// The operator Application renders from the template; the per-cloud ClusterSecretStore
			// now renders from Go (externalSecretsStoreManifest) and is applied separately AFTER the
			// operator is up (#1208). Together they carry the same identity-gated shape as before.
			files := renderAll(t, BuildFromOutputs(tc.withIdentity, cfg(tc.provider)))
			eso, ok := files["external-secrets-operator.yaml"]
			if !ok {
				t.Fatalf("external-secrets operator should render on %s", tc.provider)
			}
			// The store must NOT live inside the operator's own apply file anymore (#1208).
			if strings.Contains(eso, "ClusterSecretStore") {
				t.Errorf("ClusterSecretStore must not render inside the operator template (#1208):\n%s", eso)
			}
			store, err := externalSecretsStoreManifest(BuildFromOutputs(tc.withIdentity, cfg(tc.provider)))
			if err != nil {
				t.Fatalf("render store: %v", err)
			}
			if !strings.Contains(store, "name: "+tc.store) {
				t.Errorf("%s should render from Go with the identity fact present:\n%s", tc.store, store)
			}
			combined := eso + "\n" + store
			for _, want := range tc.want {
				if !strings.Contains(combined, want) {
					t.Errorf("%s render missing %q:\noperator:\n%s\nstore:\n%s", tc.provider, want, eso, store)
				}
			}
			// Only THIS cloud's store may render.
			for _, other := range []string{"secretstore-aws", "secretstore-gcp", "secretstore-azure", "secretstore-alibaba"} {
				if other != tc.store && strings.Contains(combined, other) {
					t.Errorf("%s must NOT render on %s", other, tc.provider)
				}
			}

			// Fail-closed: without the identity output the store must be empty and the SA annotation
			// absent, while the cloud-agnostic operator chart still ships.
			files = renderAll(t, BuildFromOutputs(tc.noIdentity, cfg(tc.provider)))
			eso, ok = files["external-secrets-operator.yaml"]
			if !ok {
				t.Fatalf("external-secrets operator should render on %s even without identity", tc.provider)
			}
			if s, _ := externalSecretsStoreManifest(BuildFromOutputs(tc.noIdentity, cfg(tc.provider))); s != "" {
				t.Errorf("no ClusterSecretStore may render on %s without its identity fact:\n%s", tc.provider, s)
			}
			for _, ann := range []string{"eks.amazonaws.com/role-arn", "iam.gke.io/gcp-service-account", "azure.workload.identity/client-id"} {
				if strings.Contains(eso, ann) {
					t.Errorf("the SA identity annotation %q must not render on %s without its identity fact:\n%s", ann, tc.provider, eso)
				}
			}
		})
	}
}

// The AGIC Application: Azure's ingress controller, gated on the three facts it cannot work
// without. The gate is deliberately three-part — a controller with no gateway reconciles onto
// nothing, and one with no identity or subscription authenticates to nothing — so each term is
// removed on its own here. A partial render would be a crash-looping pod, not a degraded install.
func TestRender_AzureApplicationGatewayIngress(t *testing.T) {
	const file = "azure-application-gateway-ingress.yaml"
	outputs := map[string]interface{}{
		"aks_cluster_name":         "aks-demo",
		"resource_group_name":      "rg-demo-development",
		"azure_subscription_id":    "00000000-0000-0000-0000-000000000001",
		"ingress_client_id":        "00000000-0000-0000-0000-0000000000dd",
		"application_gateway_name": "agw-eus-development-demo",
	}
	files := renderAll(t, BuildFromOutputs(outputs, cfg("azure")))
	agic, ok := files[file]
	if !ok {
		t.Fatalf("AGIC must render on azure with a gateway and an identity; rendered: %v", keysOf(files))
	}
	for _, want := range []string{
		"name: ingress-azure",
		"repoURL: oci://mcr.microsoft.com/azure-application-gateway/charts/ingress-azure",
		"fullnameOverride: ingress-azure",
		"subscriptionId: 00000000-0000-0000-0000-000000000001",
		"resourceGroup: rg-demo-development",
		"name: agw-eus-development-demo",
		"type: workloadIdentity",
		"identityClientID: 00000000-0000-0000-0000-0000000000dd",
	} {
		if !strings.Contains(agic, want) {
			t.Errorf("AGIC application missing %q:\n%s", want, agic)
		}
	}
	// The chart's ServiceAccount name is derived from the release name unless fullnameOverride
	// pins it, and the federated identity credential in the azure template trusts exactly
	// `system:serviceaccount:agic:ingress-azure`. A namespace change here silently breaks the
	// token exchange with no error the controller can report.
	if !strings.Contains(agic, "namespace: agic") {
		t.Errorf("AGIC must deploy into the `agic` namespace the federated credential's subject names:\n%s", agic)
	}

	for name, drop := range map[string]string{
		"no gateway":      "application_gateway_name",
		"no identity":     "ingress_client_id",
		"no subscription": "azure_subscription_id",
	} {
		t.Run(name, func(t *testing.T) {
			partial := map[string]interface{}{}
			for k, v := range outputs {
				if k != drop {
					partial[k] = v
				}
			}
			vc := cfg("azure")
			// AzureSubscriptionID falls back to the config's cloud account id, so the
			// "no subscription" case has to remove BOTH or it is not testing the gate.
			vc.CloudAccountID = ""
			if _, ok := renderAll(t, BuildFromOutputs(partial, vc))[file]; ok {
				t.Errorf("AGIC must NOT render with %s — it would install a controller that cannot work", name)
			}
		})
	}
}

// AGIC is azure-only; it must never leak onto another cloud the way a missing `eq .Provider`
// guard would let it. The inverse of TestRender_AWSUnchanged's ALB assertion.
func TestRender_AGICIsAzureOnly(t *testing.T) {
	for _, p := range []string{"aws", "gcp", "alibaba", "hetzner"} {
		files := renderAll(t, BuildFromOutputs(map[string]interface{}{
			"eks_cluster_name":         "c",
			"karpenter_sa_role":        testKarpenterRoleArn,
			"gke_cluster_name":         "c",
			"ack_cluster_name":         "c",
			"talos_cluster_name":       "c",
			"ingress_client_id":        "00000000-0000-0000-0000-0000000000dd",
			"application_gateway_name": "agw-x",
			"azure_subscription_id":    "00000000-0000-0000-0000-000000000001",
		}, cfg(p)))
		if _, ok := files["azure-application-gateway-ingress.yaml"]; ok {
			t.Errorf("AGIC must NOT render on %s", p)
		}
	}
}

// keysOf lists the rendered file names, for failure messages.
func keysOf(files map[string]string) []string {
	out := make([]string, 0, len(files))
	for k := range files {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// TestExternalDNS_AWSIsPinnedToTheZoneItMayWrite is the guard for the other half of
// --aws-zone-match-parent: the widened discovery also finds a parent zone the IAM policy grants
// nothing on, and external-dns exits FATAL on the AccessDenied. Measured on the aws full bar, run
// 50656345595 (template zone for the environment, parent zone in the same account, CrashLoopBackOff).
// The pin is the root output route53_zone_id — the zone eks.tf hands the IAM policy.
func TestExternalDNS_AWSIsPinnedToTheZoneItMayWrite(t *testing.T) {
	outputs := map[string]interface{}{
		"eks_cluster_name":          "eks-demo",
		"karpenter_sa_role":         testKarpenterRoleArn,
		"eks_irsa_external_dns_arn": "arn:aws:iam::acct-123:role/x",
		"route53_zone_id":           "Z07430796DX8KXZCKX0",
	}
	facts := BuildFromOutputs(outputs, cfg("aws"))
	if facts.Route53ZoneID != "Z07430796DX8KXZCKX0" {
		t.Fatalf("Route53ZoneID = %q, want the route53_zone_id output", facts.Route53ZoneID)
	}
	aws := renderAll(t, facts)["external-dns.yaml"]
	if aws == "" {
		t.Fatal("aws external-dns did not render at all")
	}
	// A FLAG, not a chart value: external-dns chart 1.15.0 has no zoneIdFilters key, so a value of
	// that name is silently dropped (measured on run 50680622227).
	if !strings.Contains(aws, "- --aws-zone-match-parent\n          - --zone-id-filter=Z07430796DX8KXZCKX0") {
		t.Errorf("aws external-dns must be pinned to the zone its IAM policy grants:\n%s", aws)
	}
	// txtOwnerId keeps the CUSTOMER zone id (cfg's "zone-1"), not the output: changing the owner id
	// of an existing environment would orphan every record it already wrote.
	if !strings.Contains(aws, "txtOwnerId: development-us-east-1-zone-1") {
		t.Errorf("txtOwnerId must not move to the output zone id:\n%s", aws)
	}

	if strings.Contains(aws, "zoneIdFilters") {
		t.Errorf("zoneIdFilters is not a value of the pinned chart and must not render:\n%s", aws)
	}

	// No output (an older state, or a stack that exports none) renders no filter — an EMPTY
	// --zone-id-filter would match no zone at all.
	delete(outputs, "route53_zone_id")
	if body := renderAll(t, BuildFromOutputs(outputs, cfg("aws")))["external-dns.yaml"]; strings.Contains(body, "zone-id-filter") {
		t.Errorf("no route53_zone_id output must render no --zone-id-filter:\n%s", body)
	}

	// Another cloud never reads the aws output, so it never gets the filter.
	gcp := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"gke_cluster_name":             "gke-demo",
		"external_dns_service_account": "extdns@proj.iam.gserviceaccount.com",
		"route53_zone_id":              "Z07430796DX8KXZCKX0",
	}, cfg("gcp")))["external-dns.yaml"]
	if gcp == "" || strings.Contains(gcp, "zone-id-filter") {
		t.Errorf("gcp external-dns must render, without the aws zone filter:\n%s", gcp)
	}
}

// TestExternalDNS_AWSMatchesTheParentZone is the regression guard for the defect that made every
// AWS Ingress unresolvable while external-dns reported Healthy.
//
// Route53 zone discovery filters the account's hosted zones through the SAME domainFilter external
// -dns uses for records (provider/aws/aws.go:339, v0.15.0), and `matchFilter` accepts a zone only
// when it EQUALS a filter or sits BELOW it. Alethia hands external-dns the per-environment
// subdomain (`demo.example.com`), while the customer's delegated zone is the parent
// (`example.com`) — so without `--aws-zone-match-parent` the controller finds ZERO zones, writes
// nothing, and looks perfectly healthy doing it.
//
// Measured on aws/gitops run 33095437088: the Ingress carried its ALB address for the whole
// 10-minute probe and no record appeared.
func TestExternalDNS_AWSMatchesTheParentZone(t *testing.T) {
	aws := renderAll(t, BuildFromOutputs(map[string]interface{}{
		"eks_cluster_name":          "eks-demo",
		"karpenter_sa_role":         testKarpenterRoleArn,
		"eks_irsa_external_dns_arn": "arn:aws:iam::acct-123:role/x",
	}, cfg("aws")))["external-dns.yaml"]
	if aws == "" {
		t.Fatal("aws external-dns did not render at all — every assertion below would pass vacuously")
	}
	if !strings.Contains(aws, "--aws-zone-match-parent") {
		t.Errorf("aws external-dns must pass --aws-zone-match-parent, or a cluster whose domain sits UNDER the customer's hosted zone finds no zone at all:\n%s", aws)
	}
	// The flag widens zone DISCOVERY; it must not widen which records are published. If the
	// domainFilter ever stopped being the per-environment name, the parent zone would become
	// fair game for records this deploy does not own.
	if !strings.Contains(aws, "- demo.example.com") {
		t.Errorf("aws external-dns must still bound its records by the per-environment domainFilter:\n%s", aws)
	}

	// A flag that does not exist on the other providers must not be rendered for them — external-dns
	// exits on an unknown flag, which would turn a DNS gap into a CrashLoopBackOff.
	for name, facts := range map[string]*InfraFacts{
		"gcp": BuildFromOutputs(map[string]interface{}{
			"gke_cluster_name":             "gke-demo",
			"external_dns_service_account": "extdns@proj.iam.gserviceaccount.com",
		}, cfg("gcp")),
		"azure": BuildFromOutputs(map[string]interface{}{
			"aks_cluster_name":       "aks-demo",
			"external_dns_client_id": "client-guid",
			"resource_group_name":    "rg-alethia-demo",
			"azure_subscription_id":  "00000000-0000-0000-0000-0000000000aa",
			"azure_tenant_id":        "00000000-0000-0000-0000-0000000000bb",
		}, cfg("azure")),
	} {
		body := renderAll(t, facts)["external-dns.yaml"]
		if body == "" {
			t.Fatalf("%s external-dns did not render — the negative check would pass vacuously", name)
		}
		if strings.Contains(body, "aws-zone-match-parent") {
			t.Errorf("%s external-dns must NOT carry the aws-only flag:\n%s", name, body)
		}
	}
}
