// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package secretscan

import (
	"strings"
	"testing"
)

// TestSharedCases runs every example in patterns.json: each positive trips exactly the rule it names,
// and each negative trips none. The console runs the same cases against its reader of the same file.
func TestSharedCases(t *testing.T) {
	if len(Cases()) < 20 {
		t.Fatalf("the shared cases are the false-positive bound; only %d found", len(Cases()))
	}
	for _, c := range Cases() {
		value := strings.Join(c.Parts, "")
		f, ok := ScanEnv(c.Name, value)
		switch {
		case c.Match == nil && ok:
			t.Errorf("%s: flagged as %s, want nothing", c.Name, f.Rule)
		case c.Match != nil && (!ok || f.Rule != *c.Match):
			t.Errorf("%s: got %q (matched=%v), want %s", c.Name, f.Rule, ok, *c.Match)
		}
	}
}

// TestEveryRuleHasAPositiveCase keeps a rule from being added without an example that proves it fires.
func TestEveryRuleHasAPositiveCase(t *testing.T) {
	have := map[string]bool{}
	for _, c := range Cases() {
		if c.Match != nil {
			have[*c.Match] = true
		}
	}
	for _, p := range loaded.ValuePatterns {
		if !have[p.ID] {
			t.Errorf("pattern %s has no positive case", p.ID)
		}
	}
	if !have[loaded.NameRule.ID] {
		t.Error("the name rule has no positive case")
	}
}

// TestWarningNeverEchoesTheValue: the sentence names the service, the variable and what matched, and
// not one character run of the value.
func TestWarningNeverEchoesTheValue(t *testing.T) {
	value := "postgres://app:" + "Canary-Value-7f3a@db:5432/app"
	f, ok := ScanEnv("DATABASE_URL", value)
	if !ok {
		t.Fatal("want a finding")
	}
	w := Warning("web", "DATABASE_URL", f)
	for _, frag := range []string{"Canary-Value-7f3a", value} {
		if strings.Contains(w, frag) {
			t.Fatalf("warning echoes the value: %q", w)
		}
	}
	if !strings.Contains(w, `"web"`) || !strings.Contains(w, "DATABASE_URL") || !strings.Contains(w, f.Label) {
		t.Errorf("warning must name the service, the variable and what matched: %q", w)
	}
}
