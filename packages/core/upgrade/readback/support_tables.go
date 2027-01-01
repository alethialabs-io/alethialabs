// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

// DATED TABLES — used only where the cloud has no API that returns a support end date.
//
// Every row is copied from the page named in its SourceURL on the AsOf date. A version that is not
// in a table has NO support date (Support is nil with a reason), never an estimated one. When a page
// changes, update the rows AND the AsOf; the reader surfaces AsOf so a stale table is visible.

// aksSupportAsOf is the date the AKS table below was copied.
const aksSupportAsOf = "2026-12-31"

// aksSupportSource is the AKS release calendar. AKS's kubernetesVersions API
// (Microsoft.ContainerService/locations/kubernetesVersions) returns support PLANS but no dates.
const aksSupportSource = "https://learn.microsoft.com/en-us/azure/aks/supported-kubernetes-versions"

// aksWindow is one AKS minor version's end of community support and end of long-term support.
// The calendar gives months; "Unless an explicit date is provided, the End of Life (EOL) date is the
// last day of the specified month" — so a month is written here as its last day.
type aksWindow struct {
	standardEnd string
	ltsEnd      string
}

// aksSupportTable is the AKS release calendar ("End of life") and LTS table ("LTS End of life").
// 1.38 is listed with EOL "TBD" and is deliberately absent.
var aksSupportTable = map[string]aksWindow{
	"1.29": {standardEnd: "2025-03-31", ltsEnd: "2026-04-30"},
	"1.30": {standardEnd: "2025-08-22", ltsEnd: "2026-07-31"},
	"1.31": {standardEnd: "2025-11-01", ltsEnd: "2026-11-30"},
	"1.32": {standardEnd: "2026-03-31", ltsEnd: "2027-03-31"},
	"1.33": {standardEnd: "2026-07-31", ltsEnd: "2027-07-31"},
	"1.34": {standardEnd: "2026-11-30", ltsEnd: "2027-11-30"},
	"1.35": {standardEnd: "2027-03-31", ltsEnd: "2028-03-31"},
	"1.36": {standardEnd: "2027-06-30", ltsEnd: "2028-06-30"},
	"1.37": {standardEnd: "2027-10-31", ltsEnd: "2028-10-31"},
}

// upstreamSupportAsOf is the date the upstream table below was copied.
const upstreamSupportAsOf = "2026-12-31"

// upstreamSupportSource is the Kubernetes project's release page (current releases and the
// "End-of-life releases" table). A self-run Talos cluster on hetzner has no cloud support plan;
// the upstream end of life is when the version stops receiving patches.
const upstreamSupportSource = "https://kubernetes.io/releases/"

// upstreamSupportTable maps a minor version to its upstream end-of-life date.
var upstreamSupportTable = map[string]string{
	"1.28": "2024-10-22",
	"1.29": "2025-02-28",
	"1.30": "2025-07-15",
	"1.31": "2025-11-11",
	"1.32": "2026-02-28",
	"1.33": "2026-06-28",
	"1.34": "2026-10-27",
	"1.35": "2027-02-28",
	"1.36": "2027-06-28",
	"1.37": "2027-10-28",
	"1.38": "2028-02-28",
}

// aksSupport looks the running minor up in the AKS table, on the cluster's support plan.
func aksSupport(running, supportPlan string) (*Support, string) {
	v, ok := parseVersion(running)
	if !ok {
		return nil, "could not parse the running version " + quote(running)
	}
	w, ok := aksSupportTable[v.minorKey()]
	if !ok {
		return nil, "AKS " + v.minorKey() + " has no published end of life in the table as of " + aksSupportAsOf
	}
	s := Support{
		Plan: "standard", StandardEnd: w.standardEnd, ExtendedEnd: w.ltsEnd, End: w.standardEnd,
		Source: SupportFromDatedTable, SourceURL: aksSupportSource, AsOf: aksSupportAsOf,
	}
	if supportPlan == "AKSLongTermSupport" {
		s.Plan = "extended"
		s.End = w.ltsEnd
	}
	return &s, ""
}

// upstreamSupport looks the running minor up in the upstream Kubernetes table.
func upstreamSupport(running string) (*Support, string) {
	v, ok := parseVersion(running)
	if !ok {
		return nil, "could not parse the running version " + quote(running)
	}
	end, ok := upstreamSupportTable[v.minorKey()]
	if !ok {
		return nil, "Kubernetes " + v.minorKey() + " has no published end of life in the table as of " + upstreamSupportAsOf
	}
	return &Support{
		Plan: "upstream", StandardEnd: end, End: end,
		Source: SupportFromDatedTable, SourceURL: upstreamSupportSource, AsOf: upstreamSupportAsOf,
	}, ""
}

// quote wraps a value in double quotes for a message.
func quote(s string) string { return "\"" + s + "\"" }
