// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestParseIdempotencyMode(t *testing.T) {
	for raw, want := range map[string]idempotencyMode{"": idempotencyOff, "off": idempotencyOff, "Measure": idempotencyMeasure, "enforce": idempotencyEnforce} {
		got, err := parseIdempotencyMode(raw)
		if err != nil || got != want {
			t.Errorf("parseIdempotencyMode(%q) = %q, %v; want %q", raw, got, err, want)
		}
	}
	if _, err := parseIdempotencyMode("enforced"); err == nil {
		t.Error("a typo must be refused, not read as off")
	}
}

func TestIdempotencyCompareRatchet(t *testing.T) {
	ledger := perpetualDiffBaseline{Clouds: map[string][]perpetualDiffEntry{
		"hetzner": {{Address: "hcloud_firewall.this"}, {Address: "talos_machine_secrets.this"}},
	}}
	drifted := []SoakDriftResource{{Address: "hcloud_firewall.this"}, {Address: "hcloud_network.this[0]"}}
	newAddrs, cleared := idempotencyCompare("hetzner", drifted, ledger)
	if !reflect.DeepEqual(newAddrs, []string{"hcloud_network.this[0]"}) {
		t.Errorf("new = %v; want only the unlisted address", newAddrs)
	}
	if !reflect.DeepEqual(cleared, []string{"talos_machine_secrets.this"}) {
		t.Errorf("cleared = %v; want the listed address that came back clean", cleared)
	}
	// Another cloud's ledger never excuses this one.
	if n, _ := idempotencyCompare("aws", drifted, ledger); len(n) != 2 {
		t.Errorf("aws new = %v; a hetzner entry must not cover aws", n)
	}
}

func TestIdempotencyVerdict(t *testing.T) {
	cases := []struct {
		s    IdempotencySummary
		want string
	}{
		{IdempotencySummary{}, "not measured"},
		{IdempotencySummary{Measured: true}, "PASS — a re-plan right after apply changes nothing"},
		{IdempotencySummary{Measured: true, Drifted: []SoakDriftResource{{Address: "a"}}}, "PASS (ratchet)"},
		{IdempotencySummary{Measured: true, Mode: "measure", Drifted: []SoakDriftResource{{Address: "a"}}, New: []string{"a"}}, "MEASURED (not enforced)"},
		{IdempotencySummary{Measured: true, Mode: "enforce", Drifted: []SoakDriftResource{{Address: "a"}}, New: []string{"a"}}, "FAIL"},
	}
	for _, c := range cases {
		if got := idempotencyVerdict(c.s); !strings.Contains(got, c.want) {
			t.Errorf("verdict %q does not contain %q", got, c.want)
		}
	}
}

func TestPerpetualDiffBaselineLoads(t *testing.T) {
	// The committed ledger must parse: a malformed one would fail every measured leg on a night.
	root, err := cliDemoRepoRoot()
	if err != nil {
		t.Fatal(err)
	}
	b, err := loadPerpetualDiffBaseline(filepath.Join(root, "demos", "proofs", "perpetual-diff-baseline.json"))
	if err != nil {
		t.Fatalf("committed ledger: %v", err)
	}
	for cloud, entries := range b.Clouds {
		for _, e := range entries {
			if e.Issue == "" && e.Note == "" {
				t.Errorf("%s/%s: every ledger entry needs an issue or a note saying why it is known", cloud, e.Address)
			}
		}
	}
	dir := t.TempDir()
	missing, err := loadPerpetualDiffBaseline(filepath.Join(dir, "absent.json"))
	if err != nil || len(missing.Clouds) != 0 {
		t.Errorf("a missing ledger must load as empty, got %v, %v", missing, err)
	}
	bad := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(bad, []byte(`{"aws":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPerpetualDiffBaseline(bad); err == nil {
		t.Error("a ledger without a clouds object must be refused, never read as empty")
	}
	dup := filepath.Join(dir, "dup.json")
	if err := os.WriteFile(dup, []byte(`{"clouds":{"aws":[{"address":"x","note":"n"},{"address":"x","note":"n"}]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPerpetualDiffBaseline(dup); err == nil {
		t.Error("a duplicate address must be refused")
	}
}

func TestPlanResultChanges(t *testing.T) {
	meta := []byte(`{"plan_result":{"resource_changes":[
		{"address":"aws_iam_policy.p","mode":"managed","change":{"actions":["update"]}},
		{"address":"aws_vpc.v","mode":"managed","change":{"actions":["no-op"]}},
		{"address":"data.aws_caller_identity.c","mode":"data","change":{"actions":["read"]}},
		{"address":"aws_eks_cluster.e","mode":"managed","change":{"actions":["delete","create"]}},
		{"address":"aws_x.blank","mode":"managed","change":{"actions":[]}}]}}`)
	got, err := planResultChanges(meta)
	if err != nil {
		t.Fatal(err)
	}
	want := []SoakDriftResource{
		{Address: "aws_eks_cluster.e", Kind: "planned:delete+create"},
		{Address: "aws_iam_policy.p", Kind: "planned:update"},
		{Address: "aws_x.blank", Kind: "planned:"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v\nwant %+v", got, want)
	}
	// Nothing to change: OpenTofu omits resource_changes and the runner keeps plan_result.
	if got, err := planResultChanges([]byte(`{"plan_result":{"format_version":"1.2"}}`)); err != nil || len(got) != 0 {
		t.Errorf("a no-change plan must read as zero changes, got %v, %v", got, err)
	}
	// No plan_result at all is NOT a clean plan.
	if _, err := planResultChanges([]byte(`{"plan_completed":true}`)); err == nil {
		t.Error("metadata without plan_result must be an error, never 'no changes'")
	}
}

func TestMergeIdempotencyReadsDedupsByAddress(t *testing.T) {
	got := mergeIdempotencyReads(
		[]SoakDriftResource{{Address: "a", Kind: "modified"}},
		[]SoakDriftResource{{Address: "a", Kind: "planned:update"}, {Address: "b", Kind: "planned:update"}})
	if len(got) != 2 || got[0].Address != "a" || got[1].Address != "b" {
		t.Errorf("got %+v", got)
	}
}
