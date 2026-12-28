// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestTrivyReportAggregate(t *testing.T) {
	// Two reports across the cluster; the posture sums their severity counts.
	raw := `{"items":[
	  {"report":{"summary":{"criticalCount":1,"highCount":2,"mediumCount":3,"lowCount":4}}},
	  {"report":{"summary":{"criticalCount":0,"highCount":1,"mediumCount":0,"lowCount":5}}}
	]}`
	var list trivyReportList
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		t.Fatal(err)
	}
	posture := SecurityPosture{Scanned: true, ReportCount: len(list.Items)}
	for _, item := range list.Items {
		s := item.Report.Summary
		posture.Critical += s.CriticalCount
		posture.High += s.HighCount
		posture.Medium += s.MediumCount
		posture.Low += s.LowCount
	}
	if posture.Critical != 1 || posture.High != 3 || posture.Medium != 3 || posture.Low != 9 {
		t.Errorf("unexpected aggregate: %+v", posture)
	}
	if posture.ReportCount != 2 {
		t.Errorf("expected 2 reports, got %d", posture.ReportCount)
	}
}

func TestReadSecurityPostureUnscannedWithoutCluster(t *testing.T) {
	// No cluster / CRD reachable → unscanned posture, never an error.
	p := ReadSecurityPosture(os.Stdout, os.Stderr)
	if p.Scanned {
		t.Errorf("expected Scanned=false without a cluster, got %+v", p)
	}
}

// TestAggregatePostureFindings covers the findings list: only critical and high, one per
// (vulnerability, package, image) across workloads, critical first and fixable first, capped with
// the total kept, and the image and workload named from the report.
func TestAggregatePostureFindings(t *testing.T) {
	raw := `{"items":[
	  {"metadata":{"labels":{"trivy-operator.resource.namespace":"shop","trivy-operator.resource.kind":"Deployment","trivy-operator.resource.name":"api","trivy-operator.container.name":"app"}},
	   "report":{"registry":{"server":"ghcr.io"},"artifact":{"repository":"acme/api","tag":"1.4.2"},
	     "summary":{"criticalCount":1,"highCount":2,"mediumCount":1,"lowCount":0},
	     "vulnerabilities":[
	       {"vulnerabilityID":"CVE-2024-0002","resource":"openssl","installedVersion":"3.0.1","fixedVersion":"","severity":"HIGH","title":"no fix yet"},
	       {"vulnerabilityID":"CVE-2024-0001","resource":"openssl","installedVersion":"3.0.1","fixedVersion":"3.0.8","severity":"HIGH","title":"fixable"},
	       {"vulnerabilityID":"CVE-2024-0009","resource":"zlib","installedVersion":"1.2","fixedVersion":"1.3","severity":"CRITICAL","title":"worst"},
	       {"vulnerabilityID":"CVE-2024-0100","resource":"bash","installedVersion":"5","severity":"MEDIUM"}
	     ]}},
	  {"metadata":{"labels":{"trivy-operator.resource.namespace":"shop","trivy-operator.resource.kind":"Deployment","trivy-operator.resource.name":"worker"}},
	   "report":{"registry":{"server":"ghcr.io"},"artifact":{"repository":"acme/api","tag":"1.4.2"},
	     "summary":{"criticalCount":1,"highCount":0},
	     "vulnerabilities":[
	       {"vulnerabilityID":"CVE-2024-0009","resource":"zlib","installedVersion":"1.2","fixedVersion":"1.3","severity":"CRITICAL","title":"worst"}
	     ]}}
	]}`
	var list trivyReportList
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		t.Fatal(err)
	}
	p := aggregatePosture(list)
	if p.Critical != 2 || p.High != 2 || p.Medium != 1 || p.ReportCount != 2 {
		t.Fatalf("counts = %+v", p)
	}
	if p.FindingsTotal != 3 || len(p.Findings) != 3 {
		t.Fatalf("findings = %d of %d, want 3 of 3 (the image's CVE once, the medium left out)", len(p.Findings), p.FindingsTotal)
	}
	ids := []string{p.Findings[0].ID, p.Findings[1].ID, p.Findings[2].ID}
	if ids[0] != "CVE-2024-0009" || ids[1] != "CVE-2024-0001" || ids[2] != "CVE-2024-0002" {
		t.Errorf("order = %v, want critical, then high with a fix, then high without", ids)
	}
	f := p.Findings[0]
	if f.Image != "ghcr.io/acme/api:1.4.2" || f.Workload != "shop/Deployment/api (app)" || f.Fixed != "1.3" {
		t.Errorf("first finding = %+v", f)
	}
}

// TestAggregatePostureCapsFindings keeps the most severe MaxSecurityFindings and the total.
func TestAggregatePostureCapsFindings(t *testing.T) {
	var b strings.Builder
	b.WriteString(`{"items":[{"report":{"artifact":{"repository":"r","tag":"t"},"vulnerabilities":[`)
	for i := 0; i < MaxSecurityFindings+5; i++ {
		if i > 0 {
			b.WriteString(",")
		}
		fmt.Fprintf(&b, `{"vulnerabilityID":"CVE-%04d","resource":"p","severity":"high"}`, i)
	}
	b.WriteString(`]}}]}`)
	var list trivyReportList
	if err := json.Unmarshal([]byte(b.String()), &list); err != nil {
		t.Fatal(err)
	}
	p := aggregatePosture(list)
	if len(p.Findings) != MaxSecurityFindings || p.FindingsTotal != MaxSecurityFindings+5 {
		t.Errorf("findings = %d of %d", len(p.Findings), p.FindingsTotal)
	}
	if p.Findings[0].Severity != "HIGH" {
		t.Errorf("severity = %q, want it upper-cased", p.Findings[0].Severity)
	}
}

// TestClipBoundsScannerStrings keeps a long scanner string within its bound.
func TestClipBoundsScannerStrings(t *testing.T) {
	if got := clip(strings.Repeat("x", 500), 10); len([]rune(got)) != 10 {
		t.Errorf("clip() length = %d, want 10", len([]rune(got)))
	}
	if got := clip("  short  ", 10); got != "short" {
		t.Errorf("clip() = %q", got)
	}
}
