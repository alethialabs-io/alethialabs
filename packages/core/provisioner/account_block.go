// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"regexp"
	"strings"
)

// Account-level blocks of `tofu apply` that a new beta account hits before anything is wrong with the
// design: a service not enabled, an account still being verified, a region the subscription may not
// use, a quota at its default, an account held by the cloud's risk control. Each surfaced as the raw
// SDK error, and none is fixed by changing the design or widening the connected role — each has ONE
// fix, outside Alethia, that the hint names: a support ticket type, a console page, an API to enable.
//
// Read, like every classifier in this package, from the provider's error CODE (a word-bounded match),
// never from the prose. Two exceptions, each stated where it is matched: Azure's generic
// `OperationNotAllowed` counts only when its message is about a quota, and Azure Database for
// PostgreSQL's "Provisioning is restricted in this region" is matched as text because it reaches the
// API under more than one code (LocationIsOfferRestricted, RegionIsOfferRestricted, and as a reason in
// the capabilities answer).
//
// Sources for each code are on its marker. They are matched AFTER the capacity classifier (a region
// that is merely full is retried, these never are) and BEFORE the permission classifier (a disabled
// API arrives as an HTTP 403, which is not a missing permission).

// AccountRestrictedFailureClass is the execution_metadata.failure_class value of a job the cloud
// refused because the ACCOUNT may not use the region, the size or the cloud at all until its provider
// lifts a restriction (Azure region access, Alibaba risk control).
const AccountRestrictedFailureClass = "cloud_account_restricted"

// QuotaFailureClass is the execution_metadata.failure_class value of a job the cloud refused because
// the account reached a quota or resource limit, which its owner can ask the provider to raise.
const QuotaFailureClass = "cloud_quota"

// accountBlockMarker is one provider code that means "the account is blocked from this", and what to do.
type accountBlockMarker struct {
	Cloud string
	Code  string
	Class string
	// Re matches the code in an error block.
	Re *regexp.Regexp
	// Also, when set, must hold for the block too (for a code other products reuse).
	Also func(block string) bool
	// Fix is the clause after the semicolon: what the account's owner does.
	Fix func(block string) string
	// What is the clause before it: what the cloud refused.
	What   func(block string) string
	Source string
}

// codeRe matches code as a whole token: not inside a longer identifier (QuotaExceeded is not
// ResourceQuotaExceeded's tail, but RegionIsOfferRestricted is not LocationIsOfferRestricted either).
func codeRe(code string) *regexp.Regexp {
	return regexp.MustCompile(`(?:^|[^A-Za-z0-9_.])` + regexp.QuoteMeta(code) + `(?:[^A-Za-z0-9_]|$)`)
}

// constant returns a clause that does not depend on the block.
func constant(s string) func(string) string { return func(string) string { return s } }

var (
	// reRequestID is an Alibaba request id as the SDK prints it (`RequestId: …`, `request id: …`).
	reRequestID = regexp.MustCompile(`(?i)\brequest[ _]?id"?\s*[:=]\s*"?([A-Za-z0-9-]+)`)
	// reGCPService is the API a SERVICE_DISABLED error names, from its ErrorInfo or its enable URL.
	reGCPService    = regexp.MustCompile(`"service"\s*:\s*"([a-z0-9.-]+\.googleapis\.com)"`)
	reGCPServiceURL = regexp.MustCompile(`/apis/api/([a-z0-9.-]+\.googleapis\.com)`)
	reGCPAPIName    = regexp.MustCompile(`([A-Z][A-Za-z0-9 ]+ API) has not been used in project`)
	// reGCPQuota is the quota metric a Compute Engine or GKE quota error names.
	reGCPQuota = regexp.MustCompile(`Quota '([A-Z0-9_]+)' exceeded|resource "([A-Z0-9_]+)"`)
	// reAzureQuotaFamily is the quota an Azure cores error names ("standardDSv3Family Cores quota").
	reAzureQuotaFamily = regexp.MustCompile(`exceeding approved ([A-Za-z0-9 ]+?) [Qq]uota`)
	reAzureQuotaWord   = regexp.MustCompile(`(?i)quota`)
)

// alibabaRequestID returns ", quoting request id <id>" when the block carries one, else "".
func alibabaRequestID(block string) string {
	if id := firstSubmatch(reRequestID, block); id != "" {
		return " and quote request id " + id
	}
	return ""
}

// azureRegionAccessFix is Microsoft's region access request (learn.microsoft.com: "Azure region access
// request process"; for PostgreSQL, "How to request a quota increase … enable a subscription to access
// a region").
const azureRegionAccessFix = "ask Microsoft for region access: Azure portal → Help + support → Create a support request, " +
	"Issue type \"Service and subscription limits (quotas)\", quota type for the service (\"Azure Database for PostgreSQL flexible server\", " +
	"or \"Compute-VM (core-vCPUs) subscription limit increases\"), and request region access for the region; or choose another region, then deploy again"

// accountBlockMarkers are tried in order on each error block; the first that matches decides it.
var accountBlockMarkers = []accountBlockMarker{
	// ── Alibaba ─────────────────────────────────────────────────────────────────────────────────────
	{Cloud: "alibaba", Code: "RISK.RISK_CONTROL_REJECTION", Class: AccountRestrictedFailureClass,
		What: constant("Alibaba Cloud's risk control rejected this request for the account, which no change to the deployment fixes"),
		Fix: func(b string) string {
			return "open an Alibaba Cloud support ticket (Account → Other), ask for the account to be reviewed" +
				alibabaRequestID(b) + ", then deploy again"
		},
		Source: "Alibaba OpenAPI error code, returned on a create by an account its risk control holds"},
	{Cloud: "alibaba", Code: "Rejected.LimitExceeded", Class: QuotaFailureClass,
		// A generic "reached the upper limit" code; it is the one-default-key-per-region wall only on KMS.
		Also: func(b string) bool {
			return strings.Contains(b, "CreateKey") || strings.Contains(b, "alicloud_kms_key")
		},
		What: constant("Alibaba KMS allows one default key per region, and this account's is taken (a key pending deletion keeps the slot for up to 7 days)"),
		Fix: constant("set the template variable ack_secrets_encryption_kms_key_id to an existing key (the account's default key, or a key in a KMS instance), " +
			"or buy a KMS instance in the KMS console, then deploy again (#9899)"),
		Source: "KMS CreateKey error table; captured: e2e run 51312831852 (infra/templates/project/alibaba/secrets-encryption.tf)"},

	// ── Azure ───────────────────────────────────────────────────────────────────────────────────────
	{Cloud: "azure", Code: "LocationIsOfferRestricted", Class: AccountRestrictedFailureClass,
		What:   constant("this Azure subscription is restricted from provisioning this service in the region"),
		Fix:    constant(azureRegionAccessFix),
		Source: "ARM code (azurerm postgresql_flexible_server; Microsoft Q&A on region access)"},
	{Cloud: "azure", Code: "LocationIsOfferRestrictedARM", Class: AccountRestrictedFailureClass,
		What:   constant("this Azure subscription is restricted from provisioning this service in the region"),
		Fix:    constant(azureRegionAccessFix),
		Source: "ARM code on PostgreSQL flexible server changes"},
	{Cloud: "azure", Code: "RegionIsOfferRestricted", Class: AccountRestrictedFailureClass,
		What:   constant("this Azure subscription is restricted from provisioning this service in the region"),
		Fix:    constant(azureRegionAccessFix),
		Source: "ARM code (\"Subscriptions are restricted from provisioning in this region\")"},
	{Cloud: "azure", Code: "Provisioning is restricted in this region", Class: AccountRestrictedFailureClass,
		// Prose, deliberately: Azure Database for PostgreSQL returns this sentence under more than one code.
		Re:     regexp.MustCompile(`Provisioning is restricted in this region`),
		What:   constant("this Azure subscription is restricted from provisioning this service in the region"),
		Fix:    constant(azureRegionAccessFix),
		Source: "learn.microsoft.com: Azure Database for PostgreSQL, how to resolve capacity errors"},
	{Cloud: "azure", Code: "SkuNotAvailable", Class: AccountRestrictedFailureClass,
		What: constant("this Azure subscription may not use the requested size in the region or zone"),
		Fix: constant("request access to it: Azure portal → Help + support → Create a support request, Issue type \"Service and subscription limits (quotas)\", " +
			"quota type \"Compute-VM (core-vCPUs) subscription limit increases\", naming the region and VM series (Microsoft's region access request); " +
			"or choose another size or region, then deploy again"),
		Source: "learn.microsoft.com: Azure Resource Manager, SKU not available errors"},
	{Cloud: "azure", Code: "QuotaExceeded", Class: QuotaFailureClass,
		What:   azureQuotaWhat,
		Fix:    constant(azureQuotaFix),
		Source: "AKS preflight code (\"results in exceeding approved … Cores quota\")"},
	{Cloud: "azure", Code: "OperationNotAllowed", Class: QuotaFailureClass,
		// ARM's generic refusal: a quota failure only when its message is about a quota.
		Also:   func(b string) bool { return reAzureQuotaWord.MatchString(b) },
		What:   azureQuotaWhat,
		Fix:    constant(azureQuotaFix),
		Source: "learn.microsoft.com: Azure Resource Manager, resource quota errors (Code=OperationNotAllowed … exceeding quota limits of Core)"},

	// ── AWS ─────────────────────────────────────────────────────────────────────────────────────────
	{Cloud: "aws", Code: "OptInRequired", Class: AccountSetupFailureClass,
		What: constant("this AWS account is not subscribed to the service: a new account still being activated, or an AWS Marketplace product whose terms were not accepted"),
		Fix: constant("finish the account's sign-up (payment method verified; activation can take up to 24 hours), or accept the product's terms in AWS Marketplace, " +
			"then deploy again; if it persists, open an AWS Support case (Account and billing)"),
		Source: "EC2 API common client error codes: OptInRequired"},
	{Cloud: "aws", Code: "PendingVerification", Class: AccountSetupFailureClass,
		What: constant("this AWS account is still pending verification, so it cannot create resources in this region yet"),
		Fix: constant("wait for AWS to finish verifying the account (activation can take up to 24 hours), or open an AWS Support case " +
			"(Account and billing) if it takes longer, then deploy again"),
		Source: "EC2 API common client error codes: PendingVerification"},
	{Cloud: "aws", Code: "VcpuLimitExceeded", Class: QuotaFailureClass,
		What: constant("this AWS account has reached its On-Demand vCPU quota in the region"),
		Fix: constant("request an increase in the Service Quotas console → Amazon EC2 → \"Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances\" " +
			"(or the instance family you use), or choose smaller nodes, then deploy again"),
		Source: "EC2 API client error codes for specific actions: VcpuLimitExceeded (also inside EKS AsgInstanceLaunchFailures)"},

	// ── GCP ─────────────────────────────────────────────────────────────────────────────────────────
	{Cloud: "gcp", Code: "SERVICE_DISABLED", Class: AccountSetupFailureClass,
		What: func(b string) string { return "the " + gcpAPIOf(b) + " is not enabled in this Google Cloud project" },
		Fix: func(b string) string {
			svc := gcpServiceOf(b)
			if svc == "" {
				return "enable it under APIs & Services → Library (or re-run the connection setup, which enables the APIs Alethia uses), wait a few minutes, then deploy again"
			}
			return "enable it under APIs & Services → Library, or run `gcloud services enable " + svc +
				"` (re-running the connection setup also enables the APIs Alethia uses), wait a few minutes, then deploy again"
		},
		Source: "google.rpc.ErrorInfo reason SERVICE_DISABLED (cloud.google.com/apis/design/errors)"},
	{Cloud: "gcp", Code: "accessNotConfigured", Class: AccountSetupFailureClass,
		What: func(b string) string { return "the " + gcpAPIOf(b) + " is not enabled in this Google Cloud project" },
		Fix: constant("enable it under APIs & Services → Library (or re-run the connection setup, which enables the APIs Alethia uses), " +
			"wait a few minutes, then deploy again"),
		Source: "googleapi legacy error reason for a disabled API"},
	{Cloud: "gcp", Code: "BILLING_DISABLED", Class: AccountSetupFailureClass,
		What:   constant("billing is not enabled on this Google Cloud project"),
		Fix:    constant("link a billing account under Billing → Account management for the project, then deploy again"),
		Source: "google.rpc.ErrorInfo reason BILLING_DISABLED"},
	{Cloud: "gcp", Code: "QUOTA_EXCEEDED", Class: QuotaFailureClass,
		What:   gcpQuotaWhat,
		Fix:    constant(gcpQuotaFix),
		Source: "Compute Engine operation error code QUOTA_EXCEEDED"},
	{Cloud: "gcp", Code: "GCE_QUOTA_EXCEEDED", Class: QuotaFailureClass,
		What:   gcpQuotaWhat,
		Fix:    constant(gcpQuotaFix),
		Source: "GKE operation error code GCE_QUOTA_EXCEEDED (\"Insufficient regional quota to satisfy request\")"},
	{Cloud: "gcp", Code: "quotaExceeded", Class: QuotaFailureClass,
		What:   gcpQuotaWhat,
		Fix:    constant(gcpQuotaFix),
		Source: "googleapi error reason quotaExceeded (\"Quota 'CPUS' exceeded. Limit: … in region …\")"},

	// ── Hetzner ─────────────────────────────────────────────────────────────────────────────────────
	{Cloud: "hetzner", Code: "resource_limit_exceeded", Class: QuotaFailureClass,
		What: constant("this Hetzner Cloud project has reached a resource limit (servers, cores, volumes, IPs …)"),
		Fix: constant("ask Hetzner to raise it on the Limits page of the Hetzner Console (Request limit increase), " +
			"or remove resources the project no longer needs, then deploy again"),
		Source: "hcloud-go ErrorCodeResourceLimitExceeded (\"<message> (resource_limit_exceeded, <correlation id>)\")"},
}

const azureQuotaFix = "request an increase: Azure portal → Subscriptions → the subscription → Usage + quotas → Request increase " +
	"(or a support request: Issue type \"Service and subscription limits (quotas)\", quota type \"Compute-VM (core-vCPUs) subscription limit increases\") " +
	"for the region and VM family; or choose smaller nodes, then deploy again"

const gcpQuotaFix = "request an increase under IAM & Admin → Quotas & System Limits for the project and region, " +
	"or choose smaller nodes or another region, then deploy again"

// azureQuotaWhat names the quota an Azure cores error names, when it names one.
func azureQuotaWhat(b string) string {
	if q := firstSubmatch(reAzureQuotaFamily, b); q != "" {
		return "this Azure subscription has reached its " + q + " quota in the region"
	}
	return "this Azure subscription has reached a quota in the region"
}

// gcpQuotaWhat names the quota metric a Compute Engine or GKE error names, when it names one.
func gcpQuotaWhat(b string) string {
	if m := reGCPQuota.FindStringSubmatch(b); m != nil {
		q := m[1]
		if q == "" {
			q = m[2]
		}
		return "this Google Cloud project has reached its " + q + " quota"
	}
	return "this Google Cloud project has reached a quota"
}

// gcpServiceOf returns the API a SERVICE_DISABLED error names (compute.googleapis.com), or "".
func gcpServiceOf(b string) string {
	if s := firstSubmatch(reGCPService, b); s != "" {
		return s
	}
	return firstSubmatch(reGCPServiceURL, b)
}

// gcpAPIOf names a disabled API for a sentence: "Compute Engine API (compute.googleapis.com)".
func gcpAPIOf(b string) string {
	name, svc := firstSubmatch(reGCPAPIName, b), gcpServiceOf(b)
	switch {
	case name != "" && svc != "":
		return name + " (" + svc + ")"
	case name != "":
		return name
	case svc != "":
		return svc + " API"
	}
	return "API the deploy needs"
}

func init() {
	for i := range accountBlockMarkers {
		if accountBlockMarkers[i].Re == nil {
			accountBlockMarkers[i].Re = codeRe(accountBlockMarkers[i].Code)
		}
	}
}

// accountBlockOf reads one error block against accountBlockMarkers; ok is false when none matches.
func accountBlockOf(block string) (AccountSetupFinding, bool) {
	for _, m := range accountBlockMarkers {
		if !m.Re.MatchString(block) || (m.Also != nil && !m.Also(block)) {
			continue
		}
		return AccountSetupFinding{
			Cloud:   m.Cloud,
			Code:    m.Code,
			Class:   m.Class,
			Address: firstSubmatch(reWithAddr, block),
			what:    m.What(block),
			fix:     m.Fix(block),
		}, true
	}
	return AccountSetupFinding{}, false
}
