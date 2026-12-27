// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

// SecurityPosture is the cluster's aggregated vulnerability posture, read from the
// Trivy-Operator VulnerabilityReport CRDs. `Scanned` is false when Trivy-Operator isn't
// installed (the CRD is absent) or has produced no reports yet — so the console shows an
// honest "not scanned" instead of a misleading all-clear. Mirrors the TS `SecurityReport`.
type SecurityPosture struct {
	Critical    int  `json:"critical"`
	High        int  `json:"high"`
	Medium      int  `json:"medium"`
	Low         int  `json:"low"`
	ReportCount int  `json:"report_count"`
	Scanned     bool `json:"scanned"`
	// Findings are the most severe critical and high vulnerabilities, at most MaxSecurityFindings,
	// one per (vulnerability, image). FindingsTotal counts every such pair before the cap, so the
	// console can say "the 20 most severe of 140" instead of implying the list is complete. Both are
	// omitted when nothing critical or high was found, which an older console reads as no list.
	Findings      []SecurityFinding `json:"findings,omitempty"`
	FindingsTotal int               `json:"findings_total,omitempty"`
}

// SecurityFinding is one critical or high vulnerability in one running image. Mirrors the TS
// `SecurityFinding`. Every string is clipped: they come from the scanner's database, not from us.
type SecurityFinding struct {
	ID        string `json:"id"`
	Severity  string `json:"severity"`
	Package   string `json:"package"`
	Installed string `json:"installed"`
	// Fixed is empty when no fixed version exists, which the console says in words.
	Fixed    string `json:"fixed,omitempty"`
	Title    string `json:"title,omitempty"`
	Image    string `json:"image"`
	Workload string `json:"workload"`
}

// MaxSecurityFindings bounds the list a scan reports: enough to act on, small enough to store per
// environment and to read in one window.
const MaxSecurityFindings = 20

// findingFieldMax and findingTitleMax clip the scanner's strings (an image reference or a package
// name has no business being longer; a title is a sentence).
const (
	findingFieldMax = 200
	findingTitleMax = 300
)

// trivyReportList is the trimmed shape of `kubectl get vulnerabilityreports -A -o json`.
type trivyReportList struct {
	Items []struct {
		Metadata struct {
			Labels map[string]string `json:"labels"`
		} `json:"metadata"`
		Report struct {
			Registry struct {
				Server string `json:"server"`
			} `json:"registry"`
			Artifact struct {
				Repository string `json:"repository"`
				Tag        string `json:"tag"`
				Digest     string `json:"digest"`
			} `json:"artifact"`
			Summary struct {
				CriticalCount int `json:"criticalCount"`
				HighCount     int `json:"highCount"`
				MediumCount   int `json:"mediumCount"`
				LowCount      int `json:"lowCount"`
			} `json:"summary"`
			Vulnerabilities []struct {
				VulnerabilityID  string `json:"vulnerabilityID"`
				Resource         string `json:"resource"`
				InstalledVersion string `json:"installedVersion"`
				FixedVersion     string `json:"fixedVersion"`
				Severity         string `json:"severity"`
				Title            string `json:"title"`
			} `json:"vulnerabilities"`
		} `json:"report"`
	} `json:"items"`
}

// ReadSecurityPosture aggregates the Trivy-Operator VulnerabilityReports across the cluster
// into a single posture. Best-effort: if the CRD isn't installed (Trivy not enabled) or the
// read fails, it returns an unscanned posture (Scanned=false) rather than an error, so a
// missing scanner never fails a deploy. The same probe backs the Evidence Security tab (L9).
func ReadSecurityPosture(stdout, stderr io.Writer) SecurityPosture {
	raw, err := utils.ExecuteCommandWithOutput(
		"kubectl get vulnerabilityreports.aquasecurity.github.io -A -o json",
		".",
		nil,
	)
	if err != nil {
		// Most commonly: the CRD doesn't exist (Trivy-Operator not installed). Not an error.
		fmt.Fprintf(stdout, "Security posture: Trivy-Operator not installed or no reports yet.\n")
		return SecurityPosture{Scanned: false}
	}

	var list trivyReportList
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		fmt.Fprintf(stderr, "Warning: could not parse Trivy reports: %v\n", err)
		return SecurityPosture{Scanned: false}
	}

	return aggregatePosture(list)
}

// aggregatePosture sums the reports' counts and picks the findings worth listing.
func aggregatePosture(list trivyReportList) SecurityPosture {
	posture := SecurityPosture{Scanned: true, ReportCount: len(list.Items)}
	seen := map[string]bool{}
	var findings []SecurityFinding
	for _, item := range list.Items {
		s := item.Report.Summary
		posture.Critical += s.CriticalCount
		posture.High += s.HighCount
		posture.Medium += s.MediumCount
		posture.Low += s.LowCount

		image := imageRef(item.Report.Registry.Server, item.Report.Artifact.Repository, item.Report.Artifact.Tag, item.Report.Artifact.Digest)
		workload := workloadRef(item.Metadata.Labels)
		for _, v := range item.Report.Vulnerabilities {
			sev := strings.ToUpper(v.Severity)
			if (sev != "CRITICAL" && sev != "HIGH") || v.VulnerabilityID == "" {
				continue
			}
			// One image runs in many workloads; the same vulnerability in it is one thing to fix.
			key := v.VulnerabilityID + "\x00" + v.Resource + "\x00" + image
			if seen[key] {
				continue
			}
			seen[key] = true
			findings = append(findings, SecurityFinding{
				ID:        clip(v.VulnerabilityID, findingFieldMax),
				Severity:  sev,
				Package:   clip(v.Resource, findingFieldMax),
				Installed: clip(v.InstalledVersion, findingFieldMax),
				Fixed:     clip(v.FixedVersion, findingFieldMax),
				Title:     clip(v.Title, findingTitleMax),
				Image:     clip(image, findingFieldMax),
				Workload:  clip(workload, findingFieldMax),
			})
		}
	}
	// Critical before high; a finding with a fix before one without (it is the one you can act on);
	// then by id, so two scans of the same cluster list the same rows in the same order.
	sort.SliceStable(findings, func(i, j int) bool {
		a, b := findings[i], findings[j]
		if a.Severity != b.Severity {
			return a.Severity == "CRITICAL"
		}
		if (a.Fixed != "") != (b.Fixed != "") {
			return a.Fixed != ""
		}
		if a.ID != b.ID {
			return a.ID < b.ID
		}
		return a.Image < b.Image
	})
	posture.FindingsTotal = len(findings)
	if len(findings) > MaxSecurityFindings {
		findings = findings[:MaxSecurityFindings]
	}
	posture.Findings = findings
	return posture
}

// imageRef renders a report's artifact as `server/repository:tag`, or `@digest` without a tag.
func imageRef(server, repository, tag, digest string) string {
	ref := repository
	if server != "" && repository != "" && server != "index.docker.io" {
		ref = server + "/" + repository
	}
	switch {
	case tag != "":
		return ref + ":" + tag
	case digest != "":
		return ref + "@" + digest
	}
	return ref
}

// workloadRef names what runs the image: `namespace/kind/name`, plus the container when the
// operator labelled it.
func workloadRef(labels map[string]string) string {
	parts := []string{}
	for _, k := range []string{"trivy-operator.resource.namespace", "trivy-operator.resource.kind", "trivy-operator.resource.name"} {
		if v := labels[k]; v != "" {
			parts = append(parts, v)
		}
	}
	ref := strings.Join(parts, "/")
	if c := labels["trivy-operator.container.name"]; c != "" {
		ref += " (" + c + ")"
	}
	return ref
}

// clip bounds a scanner-supplied string to limit runes.
func clip(s string, limit int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit-1]) + "…"
}
