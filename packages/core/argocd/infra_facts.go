// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"errors"
	"os"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/categories"
	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// InfraFacts is the cloud-agnostic set of provisioned-infrastructure facts the ArgoCD
// application templates render against. Common fields apply to every cloud; the
// per-cloud blocks (AWS IRSA / GCP Workload Identity / Azure Federated Identity) are
// populated only for the matching Provider and read by the templates behind
// `{{ if eq .Provider "…" }}` guards. Adding a cloud = a new BuildFromOutputs case +
// a per-cloud block here + the template branches (see packages/core/cloud/README.md).
type InfraFacts struct {
	ProjectName  string
	Environment  string
	Region       string
	Provider     string // aws | gcp | azure | alibaba | hetzner
	DomainName   string
	DNSZoneID    string
	DNSEnabled   bool   // vc.DNS.Enabled — templates must not render DNS-dependent apps without it
	DNSConnector string // vc.DNS.Provider — ""/"native" = cloud-native; "cloudflare" = the DNS connector
	// DNSCredentialPresent is true when the token the selected DNS backend needs is
	// actually available (cloudflare connector credential / hetzner HCLOUD_TOKEN).
	// The token itself NEVER lives on the facts — facts are rendered into templates.
	DNSCredentialPresent bool
	// ManagedCertificate is vc.DNS.ManagedCertificate — the canvas's "issue a managed TLS
	// certificate for this domain" switch. It is NOT a tofu output: it is the user's ASK,
	// carried verbatim from the config snapshot, and it is what gates the cert-manager
	// platform Application (infra/templates/argocd/cert-manager.yaml). Every cloud ALSO
	// fronts the same switch with its own tfvar (acm_certificate_enable,
	// cloud_dns_managed_certificate, …) for the cloud-NATIVE certificate; the in-cluster
	// issuer is the portable half, and the only half Alethia can offer on a cloud whose
	// native certificate has nothing to attach to.
	ManagedCertificate bool
	// WebhookCAConsumers names what on this deploy has an admission webhook that takes its serving
	// certificate from cert-manager (`cert-manager.io/inject-ca-from`, or a chart-rendered
	// Certificate). It is DERIVED FROM WHAT THE CONSOLE DECLARED, never from a second copy of
	// "which kinds does this cloud carry in-cluster": the add-on specs whose mapper set
	// AddOnInstall.RequiresCertManager, plus the project-level ProjectConfig.WebhookCAConsumers
	// for workloads that are not add-ons (KServe from the AI Workloads starter, #4990). One place
	// knows each, and the Go gate cannot drift from the TypeScript that emits it.
	//
	// It exists because a fail-closed webhook with no CA is not a degraded add-on, it is a broken
	// cluster: scylla-operator's ValidatingWebhookConfiguration is `failurePolicy: Fail`, so every
	// ScyllaCluster is rejected until the CA is injected. That has to install cert-manager on a
	// deploy that issues no public certificate at all — which is why the install gate and the
	// ISSUE gate are two predicates now rather than one.
	WebhookCAConsumers []string
	// PublicIngressCount is how many of the project's services get a public Ingress under
	// DomainName: manifests.PublicIngressCount over vc.Services, the same decision the app renderer
	// makes (an unset public switch follows the legacy rule, public exactly when there is a domain).
	// On Azure and Hetzner those Ingresses ask the ClusterIssuer for their certificate, so a count
	// above zero opens the issuer there even with the managed-certificate switch off (#10685).
	PublicIngressCount int
	EnableKarpenter    bool

	ClusterName     string
	ClusterEndpoint string
	ClusterArn      string // AWS EKS ARN (empty on GCP/Azure)

	AppsDestinationRepo string

	// AppsPath is the subpath within AppsDestinationRepo this environment delivers from, and it
	// means the same thing here as it does for a `namespace` or `vcluster` placement. It was
	// missing from this struct entirely, so a `dedicated` environment ignored the field: the
	// templates hardcoded a root Application at `.` plus an ApplicationSet globbing `overlays/*`,
	// and the Fabric therefore adopted EVERY overlay in the repo — including the ones its own
	// shared tiers were placing. ArgoCD reported the result as a resource ownership conflict
	// ("Deployment/adservice is part of applications … and apps-dev-1") with both Applications
	// self-healing against each other.
	//
	// Empty is the untouched path: root `.` plus the glob, exactly as before.
	AppsPath string

	// Labels are the classification + sweep-handle Kubernetes labels (cloud.ClassificationLabels)
	// stamped onto metadata.labels of every rendered ArgoCD Application/AppProject (BYOC B1.4).
	// Attribution/selection only — never secrets (facts are rendered into templates).
	Labels map[string]string

	// ── AWS (IRSA) ──────────────────────────────────────────────
	AWSAccountID      string
	VPCID             string
	ACMCertificateArn string
	// WAFWebACLArn is the REGIONAL wafv2 web ACL the template built for the project's
	// application WAF switch (root output `waf_webacl_arn`, null when the switch is off).
	// A REFERENCE, not a credential. Empty ⇒ no `wafv2-acl-arn` annotation is emitted at
	// all: the ALB controller rejects an empty annotation value and wedges the ingress.
	WAFWebACLArn       string
	IRSAExternalDNSArn string
	// Route53ZoneID is the ONE hosted zone the external-dns IAM policy grants record access to (root
	// output `route53_zone_id`: the zone the template created when cloud_dns_enabled, else the
	// customer's dns_hosted_zone — the same expression eks.tf hands the policy). external-dns.yaml
	// pins the controller to it with zoneIdFilters. Kept apart from DNSZoneID, which is the
	// customer-supplied id only and feeds txtOwnerId: changing that would orphan every record an
	// existing environment already owns.
	Route53ZoneID          string
	IRSAALBControllerArn   string
	IRSAExternalSecretsArn string // IRSA role for the external-secrets operator (gates secretstore-aws)
	NodeIAMRoleName        string
	NodeSecurityGroup      string
	KarpenterQueueName     string
	// KarpenterRoleArn is the Karpenter controller's IRSA role (root output `karpenter_sa_role`,
	// an IAM role ARN; null unless enable_karpenter is on AND the role exists). karpenter.yaml
	// annotates the chart's `karpenter/karpenter` ServiceAccount with it — the trust policy in
	// infra/templates/project/aws/irsa.tf names exactly that subject. Without it the controller
	// has no AWS identity at all, so RenderApplications refuses an enabled Karpenter that lacks it
	// (ErrKarpenterRoleMissing) rather than installing a controller that cannot launch a node.
	KarpenterRoleArn string

	// ── GCP (Workload Identity) ─────────────────────────────────
	GCPProjectID     string
	GCPExternalDNSSA string // GSA email bound to the external-dns KSA
	// GCPDNSZoneName is the Cloud DNS MANAGED-ZONE resource name (root output
	// `cloud_dns_zone_name`), not the domain. cert-manager's cloudDNS solver is rendered
	// with it explicitly because the external-dns GSA's dns.admin grant is ZONE-scoped and
	// therefore carries no project-level dns.managedZones.list — without the name the
	// solver cannot find the zone it is allowed to write to.
	GCPDNSZoneName string
	// GCPIngressSA is wired to the output key `ingress_service_account`, which NO template exports —
	// so it has been "" on every deploy since it was written. The GKE ingress lane deliberately did
	// not use it and deliberately did not export one to match: GKE's Ingress controller runs in the
	// Google-managed control plane and authenticates as the cluster's own service agent, so there is
	// no in-cluster workload identity to annotate. Left in place rather than deleted because removing
	// it is a rename across the Azure/Alibaba lanes landing beside this one; tracked separately.
	GCPIngressSA         string // GSA email for the ingress/gateway controller — SEE ABOVE: permanently empty
	GCPExternalSecretsSA string // GSA email bound to the external-secrets KSA (gates secretstore-gcp)
	// GCPArmorPolicy is the Cloud Armor security policy the template built for the project's WAF
	// switch (root output `cloud_armor_policy_name`, null when the switch is off). A REFERENCE, not
	// a credential. The NAME, because a GKE BackendConfig's `spec.securityPolicy.name` resolves a
	// bare policy name inside the cluster's own project. Empty ⇒ NO BackendConfig is rendered at all:
	// one carrying an empty securityPolicy name is not "no WAF", it is a resource the GKE ingress
	// controller rejects, which wedges the ingress — the GCP shape of the empty-wafv2-annotation trap.
	GCPArmorPolicy string

	// ── Azure (Federated / Workload Identity) ───────────────────
	AzureResourceGroup string
	AzureTenantID      string
	// AzureSubscriptionID is the subscription the project's resource group, DNS zone and gateway
	// live in. Read output-first with the config snapshot's CloudAccountID as the fallback — this
	// lane adds the `azure_subscription_id` output, and CloudAccountID is the identical value
	// azure_provider.go emits as the `subscription_id` tfvar, so the two cannot disagree about
	// what was applied.
	//
	// TWO consumers, which is why the fallback is load-bearing rather than a nicety:
	// cert-manager's azureDNS solver requires it explicitly (there is no ambient default from the
	// workload identity), and it is the AGIC chart's `appgw.subscriptionId`. Dropping the fallback
	// would leave cert-manager permanently skipped on every environment whose state predates the
	// new output — the exact latent bug the cert-manager lane fixed for Azure.
	AzureSubscriptionID    string
	AzureExternalDNSClient string // managed-identity client id for external-dns
	AzureIngressClient     string // managed-identity client id for the AGIC
	// AzureAppGatewayName is the Application Gateway AGIC reconciles Ingress objects onto, and the
	// resource the project's WAF policy binds to. Empty ⇒ this deploy provisioned no gateway, which
	// means BOTH no ingress controller and nothing for a web ACL to attach to (root output
	// `application_gateway_name`, null when the gateway is off).
	AzureAppGatewayName string
	// AzureWAFPolicyID is the Application Gateway WAF policy built for the project's WAF switch
	// (root output `waf_policy_id`, null — so "" — when the switch is off). A REFERENCE, not a
	// credential, and unlike AWS's one the runner never ATTACHES: on Azure the bind is
	// `firewall_policy_id` on the gateway, performed by the template at apply time. This fact
	// exists so the deploy can REPORT the attachment honestly, not to perform it.
	AzureWAFPolicyID           string
	AzureExternalSecretsClient string // managed-identity client id for the external-secrets operator (gates secretstore-azure)
	AzureKeyVaultURI           string // project Key Vault URI (the azurekv store's vaultUrl)

	// ── Alibaba (RRSA — RAM Roles for Service Accounts) ─────────
	AlibabaOIDCIssuerURL          string // ACK cluster OIDC issuer
	AlibabaOIDCProviderArn        string // RAM OIDC provider ARN that RRSA roles trust
	AlibabaExternalSecretsRoleArn string // RRSA RAM role for the external-secrets operator (gates secretstore-alibaba)

	// HetznerInClusterVault gates secretstore-hetzner: Hetzner has no cloud secret store, so the
	// `secret` kind is delivered by a Vault this platform installs (#2432). True only when the
	// project actually declares a secret — a Vault nobody asked for costs volumes and an audit
	// surface for nothing, and a store pointing at an absent Vault is worse than no store.
	HetznerInClusterVault bool
	// No WAF fact here, unlike AWS/GCP/Azure: the offer is withdrawn on this cloud (#1841). The
	// template buys nothing, so there is no reference to carry — wafWebACLRef falls to its ""
	// default and wafDecision reports the withdrawal rather than a purchase.

	// ── Cross-account keyless secret manager (*-xacct) ──────────
	// The ADDITIONAL foreign-account secret store the project selected (AWS SM / GCP SM / Azure KV /
	// Alibaba KMS in a DIFFERENT account than the cluster), layered on top of the native store. Built
	// from the connector provider_config (categories.DominantKeylessSecretTarget), NOT tofu outputs —
	// the cross-account read is performed by ESO itself. Empty → no cross-account store renders
	// (fail-closed). The store renders only when BOTH these AND the cloud's external-secrets identity
	// fact above are present. An identity/resource REFERENCE, never a key.
	SecretsXacctRef             string // aws/alibaba: target role ARN the ESO identity assumes; azure: target Key Vault URL
	SecretsXacctRegion          string // aws, alibaba
	SecretsXacctProjectID       string // gcp: the target project the store reads
	SecretsXacctOIDCProviderRef string // alibaba only: the target-account RAM OIDC provider ARN (see KeylessSecretTarget)
	SecretsXacctExternalID      string // aws only, OPTIONAL: the sts:ExternalId the target role's trust policy requires (see KeylessSecretTarget)
	// SecretsXacctSlug is the *-xacct connector slug that selected the store (e.g. "aws-sm-xacct").
	// The cross-account store is DOMINANT per project, so the manifest lane needs the slug to tell
	// WHICH project secrets may be read through it: a secret selecting a DIFFERENT xacct slug has no
	// store of its own and must stay unresolved rather than silently read the dominant account.
	SecretsXacctSlug string

	// ── Pluggable SaaS secret store (Vault / OpenBao / Doppler / generic Vault-compatible) ──
	// The credential-based external store the project selected via the `secrets` connector, that ESO
	// reads IN-CLUSTER with a STATIC token seeded into an in-cluster Secret (categories.SecretsSaaSStore).
	// Cloud-AGNOSTIC (renders on any provider incl. Hetzner, which has no native store), and REPLACES
	// the native store as the secret source. nil → none selected, or the store has no first-class ESO
	// runtime-read path on the pinned chart (infisical / 1Password — documented exclusions). Built from
	// the connector provider_config + a credential-presence check (fail-closed); the token itself is
	// seeded out-of-band by the runner and NEVER lives on the facts (facts render into manifests).
	SecretsSaaS *categories.SecretsSaaSStore
}

// XacctSecretStore reports the cross-account (*-xacct) ClusterSecretStore for this deploy.
// `name` is the store externalSecretsStoreTemplate actually renders ("secretstore-<cloud>-xacct")
// and is "" when the render gate is closed; `selected` says whether the project chose a
// cross-account secret manager at all, so a caller can tell "not selected" (stay silent) from
// "selected but fail-closed" (say so, loudly).
//
// SINGLE GATE. The template's *-xacct branches, CleanupSkippedInfraServices' reap map,
// externalSecretsXacctStoreDecision and the manifest lane that points ExternalSecrets at the store
// all read this, so they cannot drift apart — the drift is not hypothetical: the decision used to
// report "installed" for facts the template renders nothing for, because the two lists of gate
// conditions were maintained by hand in four places.
//
// Fail-closed on both halves of every lane: the CLUSTER's own external-secrets identity fact must be
// present (without it ESO has nothing to authenticate as) AND the cross-account target from the
// connector provider_config must be present (without it there is nothing to read).
func (f *InfraFacts) XacctSecretStore() (name string, selected bool) {
	selected = f.SecretsXacctRef != "" || f.SecretsXacctProjectID != ""
	if !selected {
		return "", false
	}
	renders := false
	switch f.Provider {
	case "aws":
		renders = f.IRSAExternalSecretsArn != "" && f.SecretsXacctRef != ""
	case "gcp":
		renders = f.GCPExternalSecretsSA != "" && f.SecretsXacctProjectID != ""
	case "azure":
		renders = f.AzureExternalSecretsClient != "" && f.SecretsXacctRef != ""
	case "alibaba":
		renders = f.AlibabaExternalSecretsRoleArn != "" && f.SecretsXacctRef != "" && f.SecretsXacctOIDCProviderRef != ""
	}
	if !renders {
		return "", true
	}
	return categories.XacctStoreName(f.Provider), true
}

// DNSProvider maps the cloud (and DNS connector) to the external-dns `provider` value.
// An empty return means "no working external-dns backend for this configuration" — the
// template's render gate skips the app entirely rather than deploying a broken one
// (the pre-parity behavior was to fall back to "aws" on every unknown cloud, which shipped
// external-dns with a malformed IRSA annotation on alibaba/hetzner).
func (f *InfraFacts) DNSProvider() string {
	// A non-native DNS connector overrides the cloud-native backend on every cloud.
	// Cloudflare is the only pluggable DNS connector today; it renders only when its
	// api_token credential actually reached the job (fail-closed, not crash-loop).
	if f.DNSConnector != "" && f.DNSConnector != "native" {
		if f.DNSConnector == "cloudflare" && f.DNSCredentialPresent {
			return "cloudflare"
		}
		return ""
	}
	switch f.Provider {
	case "aws":
		return "aws"
	case "gcp":
		// Same honesty rule: without the Workload Identity GSA output the controller
		// would ship with an empty identity annotation and crash-loop.
		if f.GCPExternalDNSSA == "" {
			return ""
		}
		return "google"
	case "azure":
		// The SAME four facts CertManagerSolver() requires, and for the same reason: the
		// azure provider reads a config FILE (see azureDNSConfigJSON), and v0.15.0's
		// getConfig() os.ReadFile()s it unconditionally before it applies any flag
		// override. A pod given the identity annotation but no resource group or
		// subscription does not fail an auth check — it dies on
		// `failed to read Azure config file '/etc/kubernetes/azure.json'` and
		// CrashLoopBackOffs, while ArgoCD reports the Application Synced. Checking only
		// the client id here is what let that ship (#2868).
		if f.AzureExternalDNSClient == "" || f.AzureResourceGroup == "" ||
			f.AzureSubscriptionID == "" || f.AzureTenantID == "" {
			return ""
		}
		return "azure"
	case "alibaba":
		// "alibabacloud" once RRSA identity is provisioned (A5); no identity → honest skip.
		return ""
	case "hetzner":
		// Hetzner Cloud DNS via the official external-dns webhook sidecar, driven by the
		// same Cloud API token the connector already holds.
		if !f.DNSCredentialPresent {
			return ""
		}
		return "webhook"
	default:
		return ""
	}
}

// missingAzureDNSOutputs names the azure template outputs external-dns needs and this deploy
// did not get, in the order outputs.tf declares them. It exists so the SKIP REASON can say
// which fact is absent instead of guessing at the identity — the four are checked in one place
// (DNSProvider) and reported from another (externalDNSSkipReason), and the two drifting apart
// is what made #2868's predecessor reason wrong rather than merely vague.
//
// Returns nil when all four are present, which is the "then why did the gate close?" case: the
// caller falls through to the generic reason rather than claiming nothing is missing.
func (f *InfraFacts) missingAzureDNSOutputs() []string {
	var missing []string
	for _, o := range []struct {
		output string
		value  string
	}{
		{"external_dns_client_id", f.AzureExternalDNSClient},
		{"resource_group_name", f.AzureResourceGroup},
		{"azure_subscription_id", f.AzureSubscriptionID},
		{"azure_tenant_id", f.AzureTenantID},
	} {
		if o.value == "" {
			missing = append(missing, o.output)
		}
	}
	return missing
}

// certManagerDNS01Solvers maps a cloud to the cert-manager DNS01 solver stanza that can
// actually issue there. It is an ALLOWLIST of solvers cert-manager ships IN THE BOX, and
// the exclusions are as load-bearing as the entries:
//
//	aws     — route53,  authenticated by the IRSA role external-dns already holds.
//	gcp     — clouddns, authenticated by the Workload-Identity GSA external-dns already holds.
//	azure   — azuredns, authenticated by the federated identity external-dns already holds.
//	alibaba — EXCLUDED. cert-manager has no AliDNS solver; it needs a third-party webhook
//	          (cert-manager-webhook-alidns). external-dns is already skipped on Alibaba for
//	          the sibling upstream gap (external-dns#5019), so the cloud has no in-cluster
//	          DNS automation of any kind today.
//	hetzner — hetzner-webhook: cert-manager ships no Hetzner solver, so the platform installs
//	          Hetzner's official webhook (cert-manager-webhook-hetzner, in cert-manager.yaml)
//	          beside the controller, authenticated by the Hetzner Cloud API token the deploy
//	          already holds, seeded into the cert-manager namespace (CertManagerHetznerSeedFor),
//	          exactly as external-dns's webhook sidecar is fed the same token (#10685).
//
// DNS01 and not HTTP01 on purpose: HTTP01 needs an ingress that is already reachable, and
// DNS01 needs only the zone, which every one of these clouds provisions.
var certManagerDNS01Solvers = map[string]string{
	"aws":     "route53",
	"gcp":     "clouddns",
	"azure":   "azuredns",
	"hetzner": CertManagerHetznerSolver,
}

// CertManagerHetznerSolver is the solver name for Hetzner's DNS01 webhook.
const CertManagerHetznerSolver = "hetzner-webhook"

// CertManagerSolver returns the cert-manager DNS01 solver this deploy can honestly issue
// with, or "" when it cannot. It is the SINGLE GATE for the cert-manager platform add-on:
// the render template (infra/templates/argocd/cert-manager.yaml), certManagerDecision and
// CleanupSkippedInfraServices all read THIS, so they cannot drift into disagreeing about
// whether cert-manager shipped — the failure the ClusterSecretStore lanes hit twice.
//
// It fails closed on three separate things, because each of them produces an issuer that
// looks installed and never issues:
//
//   - a cloud with no solver (alibaba — see certManagerDNS01Solvers), or hetzner without the
//     Cloud API token its webhook authenticates with;
//   - a NON-NATIVE DNS connector (cloudflare): the cloud's own zone is then not
//     authoritative for the domain, so a route53/clouddns/azuredns solver would write its
//     TXT record into a zone the ACME server never queries. cert-manager does ship a
//     cloudflare solver, but it needs the connector's api_token seeded into the
//     cert-manager namespace, which no lane has built yet;
//   - a MISSING identity/zone fact: the solver authenticates as external-dns's identity, so
//     without that identity (or, on GCP, without the zone NAME its zone-scoped grant makes
//     mandatory) the challenge cannot be written at all.
func (f *InfraFacts) CertManagerSolver() string {
	solver, ok := certManagerDNS01Solvers[f.Provider]
	if !ok {
		return ""
	}
	if f.DNSConnector != "" && f.DNSConnector != "native" {
		return ""
	}
	switch f.Provider {
	case "aws":
		if f.IRSAExternalDNSArn == "" {
			return ""
		}
	case "gcp":
		if f.GCPExternalDNSSA == "" || f.GCPProjectID == "" || f.GCPDNSZoneName == "" {
			return ""
		}
	case "azure":
		if f.AzureExternalDNSClient == "" || f.AzureResourceGroup == "" ||
			f.AzureSubscriptionID == "" || f.AzureTenantID == "" {
			return ""
		}
	case "hetzner":
		// The webhook authenticates with the Hetzner Cloud API token; without it every challenge
		// would fail at the Hetzner API, so no issuer rather than one that never issues.
		if !f.DNSCredentialPresent {
			return ""
		}
	}
	return solver
}

// CertManagerIssuerEnabled reports whether a ClusterIssuer can honestly be created: the user asked
// for a managed certificate, DNS is on with a domain to issue for, and this cloud has a DNS01
// solver that can actually complete a challenge.
//
// This is the ORIGINAL CertManagerEnabled predicate, unchanged, under the name that says what it
// actually decides. Everything that touches the ISSUER reads this one — certManagerIssuerManifest
// and the ClusterIssuer arm of CleanupSkippedInfraServices — because the issuer template
// structurally requires a solver: with Solver == "" every arm of its `if` is false and it would
// render a `dns01:` key with an empty body. An issuer is not a thing you can install "partly".
func (f *InfraFacts) CertManagerIssuerEnabled() bool {
	return (f.ManagedCertificate || f.PublicIngressNeedsIssuer()) &&
		f.DNSEnabled && f.DomainName != "" && f.CertManagerSolver() != ""
}

// PublicIngressNeedsIssuer reports whether a public service's Ingress on this deploy asks the
// ClusterIssuer for its certificate: at least one service gets a public Ingress, on a cloud whose
// Ingress names the issuer (Azure and Hetzner, see manifests.ingressExposure). AWS serves the ACM
// certificate from the ALB and GCP/Alibaba public Ingresses are unchanged, so there the issuer is
// still opened only by the managed-certificate switch.
func (f *InfraFacts) PublicIngressNeedsIssuer() bool {
	return f.PublicIngressCount > 0 && (f.Provider == "azure" || f.Provider == "hetzner")
}

// CertManagerHetznerWebhookEnabled gates the Hetzner DNS01 webhook Application in cert-manager.yaml
// and its token Secret: exactly when the issuer renders with the Hetzner solver.
func (f *InfraFacts) CertManagerHetznerWebhookEnabled() bool {
	return f.CertManagerIssuerEnabled() && f.CertManagerSolver() == CertManagerHetznerSolver
}

// PlatformTraefikApp is the platform Traefik's ArgoCD Application, release and namespace name.
const PlatformTraefikApp = "alethia-ingress"

// PlatformTraefikEnabled gates the platform Traefik (infra/templates/argocd/traefik.yaml): the
// ingress controller installed where the cloud brings none — Hetzner always, Azure when the deploy
// provisioned no Application Gateway. manifests.ingressExposure picks the class from the same fact
// (the application_gateway_name output), so an Ingress never names a controller that is absent.
// Installed whether or not a service is public yet, so switching one public needs no new controller.
func (f *InfraFacts) PlatformTraefikEnabled() bool {
	return f.Provider == "hetzner" || (f.Provider == "azure" && f.AzureAppGatewayName == "")
}

// CertManagerWebhookCARequired reports whether something on this deploy needs the cert-manager
// CONTROLLER for an admission webhook's serving certificate, independently of whether any public
// certificate is ever issued.
func (f *InfraFacts) CertManagerWebhookCARequired() bool { return len(f.WebhookCAConsumers) > 0 }

// CertManagerEnabled reports whether the cert-manager platform Application renders for this deploy.
// Kept as a method, and kept under THIS NAME, so the Go decision and the YAML template read the
// same predicate rather than two copies of the same `and` — the template gate is literally
// `{{- if .CertManagerEnabled }}` and TestCertManagerGateMatchesTemplate pins that literal.
//
// ── WHY THIS IS NO LONGER THE SAME QUESTION AS "can it issue?" ──
//
// It used to be, and that was right while cert-manager had exactly one job here. It has two now,
// and they need different answers:
//
//	ISSUE a public certificate  → needs a DNS01 solver, a domain, and the user's ask.
//	INJECT a webhook CA         → needs none of those. A self-signed Issuer signs an operator's
//	                              own webhook certificate, and no ACME challenge is involved.
//
// Collapsing them refused cert-manager on hetzner — correctly then, for issuing — and thereby also
// refused every operator whose webhook is fail-closed, which is how `nosql` came to read as a
// cloud ceiling when ScyllaDB carries the kind perfectly well (#3228).
//
// The gate's stated concern is preserved exactly, because it was always about the ISSUER:
// cert_manager_test.go's "ships an issuer-less controller on clouds that cannot solve a DNS01
// challenge". A controller installed for a webhook CA is not issuer-less by accident — it is
// deliberately issuer-free, and certManagerDecision says so in those words rather than claiming a
// ClusterIssuer that does not exist.
func (f *InfraFacts) CertManagerEnabled() bool {
	return f.CertManagerIssuerEnabled() || f.CertManagerWebhookCARequired()
}

// ErrKarpenterRoleMissing is the named refusal for an enabled Karpenter with no IRSA role: the
// `karpenter_sa_role` output was null or absent. Rendering the Application anyway would install a
// controller with no AWS identity, which can neither launch nor terminate a node nor read its
// interruption queue (#6559) — so the render fails instead, and the deploy reports it.
var ErrKarpenterRoleMissing = errors.New("refusing to render Karpenter: enable_karpenter is on but the " +
	"karpenter_sa_role output is empty, so the controller would have no IRSA role " +
	"(eks.amazonaws.com/role-arn) and could not launch nodes — re-apply the project so the role output exists")

// KarpenterServiceAccountRoleArn returns the role ARN karpenter.yaml annotates the controller's
// ServiceAccount with, or ErrKarpenterRoleMissing when there is none. It is called from INSIDE the
// template's own `if and (eq .Provider "aws") .EnableKarpenter` block, so the refusal and the
// install gate are one condition and cannot drift: text/template aborts the render on the error.
func (f *InfraFacts) KarpenterServiceAccountRoleArn() (string, error) {
	if strings.TrimSpace(f.KarpenterRoleArn) == "" {
		return "", ErrKarpenterRoleMissing
	}
	return f.KarpenterRoleArn, nil
}

// BuildFromOutputs assembles InfraFacts from the tofu outputs for the config's cloud.
// Common facts come from the ProjectConfig; the cloud-specific cluster + workload-identity
// outputs are extracted per provider. Every cloud gets an explicit case — an unknown
// provider yields common facts only, never another cloud's output keys.
func BuildFromOutputs(outputs map[string]interface{}, vc *types.ProjectConfig) *InfraFacts {
	enableKarpenter := false
	if v, ok := vc.Cluster.ProviderConfig["enable_karpenter"]; ok {
		if b, ok := v.(bool); ok {
			enableKarpenter = b
		}
	}

	f := &InfraFacts{
		ProjectName:          vc.ProjectName,
		Environment:          string(vc.EnvironmentStage),
		Region:               vc.Region,
		Provider:             string(vc.Provider),
		DomainName:           vc.DNS.DomainName,
		DNSZoneID:            vc.DNS.ZoneID,
		DNSEnabled:           vc.DNS.Enabled,
		DNSConnector:         vc.DNS.Provider,
		DNSCredentialPresent: dnsCredentialPresent(vc),
		ManagedCertificate:   managedCertificateAsk(vc),
		WebhookCAConsumers:   webhookCAConsumers(vc),
		PublicIngressCount:   manifests.PublicIngressCount(vc.Services, vc.DNS.DomainName),
		EnableKarpenter:      enableKarpenter,
		AppsDestinationRepo:  vc.Repositories.AppsDestinationRepo,
		AppsPath:             strings.TrimSpace(vc.Repositories.AppsPath),
		Labels:               cloud.ClassificationLabels(vc),
	}

	// Switch on the string form: the per-cloud output keys are string-addressed, and the
	// string-literal cases below are clearer here than the CloudProvider constants.
	switch string(vc.Provider) {
	case "gcp":
		f.ClusterName = ExtractOutput(outputs, "gke_cluster_name")
		f.ClusterEndpoint = ExtractOutput(outputs, "gke_cluster_endpoint")
		f.GCPProjectID = firstNonEmpty(ExtractOutput(outputs, "gcp_project_id"), vc.CloudAccountID)
		f.GCPExternalDNSSA = ExtractOutput(outputs, "external_dns_service_account")
		f.GCPDNSZoneName = ExtractOutput(outputs, "cloud_dns_zone_name")
		f.GCPIngressSA = ExtractOutput(outputs, "ingress_service_account")
		f.GCPExternalSecretsSA = ExtractOutput(outputs, "external_secrets_service_account")
		// `cloud_armor_policy_name` is exported by infra/templates/project/gcp/outputs.tf and is null
		// when the Cloud Armor canvas switch is off — ExtractOutput yields "" for a null, which is
		// exactly the "attach nothing" signal wafWebACLRef wants. The spelling is pinned from BOTH
		// sides: checks_ingress_armor.tftest.hcl asserts the output name in the template, and here
		// TestBuildFromOutputs_GCPIngressFacts locks the output→fact wiring while
		// TestGCPFactsReadOnlyDeclaredRootOutputs requires every key this case reads to be a
		// declared root output (both in gke_ingress_test.go).
		f.GCPArmorPolicy = ExtractOutput(outputs, "cloud_armor_policy_name")
	case "azure":
		f.ClusterName = ExtractOutput(outputs, "aks_cluster_name")
		f.ClusterEndpoint = ExtractOutput(outputs, "aks_cluster_endpoint")
		f.AzureResourceGroup = ExtractOutput(outputs, "resource_group_name")
		// Output FIRST, snapshot as the fallback — and the fallback is the load-bearing half.
		//
		// The cert-manager lane read this from `vc.CloudAccountID` alone, correctly at the time:
		// the azure template declared `subscription_id` as an input VARIABLE and exported no
		// output for it, so ExtractOutput would have returned "" forever — the permanently-empty
		// fact bug GCPIngressSA already carries. This lane ADDS `azure_subscription_id` to
		// outputs.tf, so that reasoning stops holding the moment both land.
		//
		// firstNonEmpty satisfies both: a deploy whose state predates the new output still
		// resolves from the snapshot (CloudAccountID is the identical value azure_provider.go
		// emits as that tfvar, so the two cannot disagree about what was applied), and a fresh
		// one prefers the output the template actually produced. Taking either side alone would
		// have broken the other: snapshot-only leaves AGIC without the authoritative value, and
		// output-only leaves cert-manager permanently skipped on every pre-existing environment.
		f.AzureSubscriptionID = firstNonEmpty(ExtractOutput(outputs, "azure_subscription_id"), vc.CloudAccountID)
		f.AzureTenantID = firstNonEmpty(ExtractOutput(outputs, "azure_tenant_id"), vc.CloudAccountID)
		f.AzureExternalDNSClient = ExtractOutput(outputs, "external_dns_client_id")
		// `ingress_client_id` was read here long before any template exported it, so this fact was
		// permanently "" and the AGIC render gate could never open. The azure template emits it now.
		f.AzureIngressClient = ExtractOutput(outputs, "ingress_client_id")
		f.AzureAppGatewayName = ExtractOutput(outputs, "application_gateway_name")
		// null when azure_waf_enabled is off — ExtractOutput yields "" for a null, which is exactly
		// the "there is nothing to attach" signal wafDecision wants.
		f.AzureWAFPolicyID = ExtractOutput(outputs, "waf_policy_id")
		f.AzureExternalSecretsClient = ExtractOutput(outputs, "external_secrets_client_id")
		f.AzureKeyVaultURI = ExtractOutput(outputs, "key_vault_uri")
	case "alibaba":
		f.ClusterName = ExtractOutput(outputs, "ack_cluster_name")
		f.ClusterEndpoint = ExtractOutput(outputs, "ack_cluster_endpoint")
		f.VPCID = ExtractOutput(outputs, "vpc_id")
		f.AlibabaOIDCIssuerURL = ExtractOutput(outputs, "rrsa_oidc_issuer_url")
		f.AlibabaOIDCProviderArn = ExtractOutput(outputs, "rrsa_oidc_provider_arn")
		f.AlibabaExternalSecretsRoleArn = ExtractOutput(outputs, "external_secrets_ram_role_arn")
		// No `waf_instance_id` read: the template no longer exports one (#1841).
		// The RRSA facts feed workload-identity for in-cluster components (the
		// external-secrets store renders off the role ARN above). external-dns's
		// alibabacloud provider does NOT
		// support RRSA upstream (kubernetes-sigs/external-dns#5019), so DNSProvider()
		// still skips external-dns on alibaba — an honest gap, recorded in the docs.
	case "hetzner":
		f.ClusterName = ExtractOutput(outputs, "talos_cluster_name")
		f.ClusterEndpoint = ExtractOutput(outputs, "talos_cluster_endpoint")
		// No cloud IAM on Hetzner — no identity block by design.
		//
		// Which is exactly why this fact is derived from the SNAPSHOT and not from an output: the
		// `secret` kind is carried by an in-cluster Vault, so nothing about it reaches tofu state.
		// Deriving it through HetznerVaultFor keeps ONE predicate deciding whether the Vault, its
		// bootstrap Job and its ClusterSecretStore all exist — three things that are useless apart.
		f.HetznerInClusterVault = HetznerVaultFor(vc) != nil
	case "aws":
		f.ClusterName = ExtractOutput(outputs, "eks_cluster_name")
		f.ClusterEndpoint = ExtractOutput(outputs, "eks_cluster_endpoint")
		f.ClusterArn = ExtractOutput(outputs, "eks_cluster_arn")
		f.AWSAccountID = vc.CloudAccountID
		f.VPCID = ExtractOutput(outputs, "vpc_id")
		f.ACMCertificateArn = ExtractOutput(outputs, "acm_certificate_arn")
		// null when application_waf_enabled is off — ExtractOutput yields "" for a null, which
		// is exactly the "attach nothing" signal wafDecision and the ingress annotation want.
		f.WAFWebACLArn = ExtractOutput(outputs, "waf_webacl_arn")
		f.IRSAExternalDNSArn = ExtractOutput(outputs, "eks_irsa_external_dns_arn")
		f.Route53ZoneID = ExtractOutput(outputs, "route53_zone_id")
		f.IRSAALBControllerArn = ExtractOutput(outputs, "eks_irsa_alb_controller_arn")
		f.IRSAExternalSecretsArn = ExtractOutput(outputs, "eks_irsa_external_secrets_arn")
		f.NodeIAMRoleName = ExtractOutput(outputs, "node_iam_role_name")
		f.NodeSecurityGroup = ExtractOutput(outputs, "node_security_group")
		f.KarpenterQueueName = ExtractOutput(outputs, "karpenter_queue_name")
		f.KarpenterRoleArn = ExtractOutput(outputs, "karpenter_sa_role")
	case "civo":
		// Managed Civo Kubernetes. No cloud IAM to federate in-cluster components to, so the
		// cluster's identity is the only cloud fact.
		f.ClusterName = ExtractOutput(outputs, "civo_cluster_name")
		f.ClusterEndpoint = ExtractOutput(outputs, "civo_cluster_endpoint")
	default:
		// Unknown/connect-only clouds (digitalocean): common facts only — never
		// fall through to another cloud's output keys.
	}

	// Cross-account keyless secret manager: the target lives in the connector's provider_config, not the
	// tofu outputs (ESO performs the cross-account read). A misconfigured target was already rejected
	// fail-closed by Compose pre-plan; here a nil/error target simply renders no cross-account store
	// (also fail-closed). Guard on the cluster cloud so a stray cross-cloud target never renders.
	if t, err := categories.DominantKeylessSecretTarget(vc); err == nil && t != nil && t.Provider == f.Provider {
		f.SecretsXacctRef = t.TargetRef
		f.SecretsXacctRegion = t.Region
		f.SecretsXacctProjectID = t.TargetProjectID
		f.SecretsXacctOIDCProviderRef = t.TargetOIDCProviderRef
		f.SecretsXacctExternalID = t.TargetExternalID
		f.SecretsXacctSlug = t.Slug
	}

	// Pluggable SaaS secret store (Vault / OpenBao / Doppler / generic Vault-compatible). Cloud-agnostic
	// and credential-based: DominantSecretsSaaSStore runs the provider's Validate over the job's
	// ConnectorCredentials, so a nil/error result means the store's token/config is absent — render no
	// store (fail-closed), which also stops us pointing an ESO store at a Secret the seeder would refuse
	// to write. The token is seeded separately by the runner; only the non-secret descriptor lands here.
	if s, err := categories.DominantSecretsSaaSStore(vc); err == nil && s != nil {
		f.SecretsSaaS = s
	}

	return f
}

// dnsCredentialPresent reports whether the token the config's DNS backend needs is
// available in this process. Cloudflare's api_token arrives on the job at claim time
// (ConnectorCredentials); Hetzner's Cloud API token is the runner's activated
// HCLOUD_TOKEN. Cloud-native backends (aws/gcp/azure) authenticate via workload
// identity, not a token — they report true and are gated on their identity outputs
// in DNSProvider() instead.
func dnsCredentialPresent(vc *types.ProjectConfig) bool {
	if vc.DNS.Provider == "cloudflare" {
		return vc.ConnectorCredentialFor("dns", "cloudflare")["api_token"] != ""
	}
	if vc.Provider == "hetzner" {
		return os.Getenv("HCLOUD_TOKEN") != ""
	}
	return true
}

// firstNonEmpty returns the first non-empty string.
func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func ExtractOutput(outputs map[string]interface{}, key string) string {
	val, ok := outputs[key]
	if !ok || val == nil {
		return ""
	}
	if s, ok := val.(string); ok {
		return s
	}
	if m, ok := val.(map[string]interface{}); ok {
		if v, ok := m["value"].(string); ok {
			return v
		}
	}
	return ""
}

// managedCertificateAsk resolves the canvas's managed-certificate switch, honouring an explicitly
// set `provider_config` override in BOTH directions.
//
// It lives HERE, once, rather than in each provider, and that move is the point (#1858).
//
// The override used to be per-provider, seeding a local from the typed field and then mutating the
// cloud's own tfvar. That worked while every cloud's certificate came from OpenTofu. It stopped
// working the moment gcp and azure converged onto cert-manager: with no certificate tfvar there was
// nothing left for the override to mutate, so the key kept being ACCEPTED and silently changed
// nothing — an escape hatch that looks live and is not, which is the exact defect class the
// offer-parity programme exists to remove.
//
// InfraFacts is where the decision now lives (CertManagerEnabled reads ManagedCertificate), so
// overriding here covers every cloud — converged or not — and is written once instead of five times.
//
// ⚠️ THE KEY IS SPELLED DIFFERENTLY PER CLOUD. aws has always used `acm_certificate`; gcp, azure and
// alibaba use `managed_certificate` (see dnsSwitchCells in packages/core/cloud/dns_switches_test.go).
// Accepting only one spelling would silently drop the override on the other clouds — the same shape
// of failure this function exists to fix.
//
// Seeded from the typed field rather than OR-ed, so the override can turn something back OFF; an OR
// would make provider_config write-only. A wrong-typed value is ignored and the typed field
// survives, matching what the providers did.
func managedCertificateAsk(vc *types.ProjectConfig) bool {
	ask := vc.DNS.ManagedCertificate
	key := "managed_certificate"
	if vc.Provider == "aws" {
		key = "acm_certificate"
	}
	if v, ok := vc.DNS.ProviderConfig[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return ask
}

// webhookCAConsumers lists everything on this deploy that needs the cert-manager controller for an
// admission-webhook CA: the add-ons that declared RequiresCertManager, plus the non-add-on
// workloads the project itself declared in ProjectConfig.WebhookCAConsumers (KServe from the AI
// Workloads starter, #4990). Both feed the same fact, so there is one install gate and one
// cert-manager Application however the need arrived; a name present in both appears once.
//
// It reads the INSTALL SPECS, which is the whole point: the alternative — asking "is this hetzner
// and does the project have a nosql node?" — would put a second copy of the carriage decision in
// Go, where it would silently stop agreeing with the TypeScript mapper the day a second operator
// needs a webhook CA, or the day another cloud carries a kind in-cluster. The spec that causes the
// requirement is the only thing that states it.
//
// Sorted, so the facts render deterministically and a decision string built from them does not
// churn between deploys on map-iteration order alone.
func webhookCAConsumers(vc *types.ProjectConfig) []string {
	seen := map[string]bool{}
	var ids []string
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		ids = append(ids, id)
	}
	for _, a := range vc.AddOns {
		if a.RequiresCertManager {
			add(a.ID)
		}
	}
	for _, c := range vc.WebhookCAConsumers {
		add(c)
	}
	sort.Strings(ids)
	return ids
}
