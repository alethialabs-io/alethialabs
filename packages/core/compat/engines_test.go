// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package compat

// The engine catalog (IAC-P2b, docs/design/iac-engine-selection.md §1): its shipped content, its
// methods, and the loader's field rules. Each rule is proved by mutating the SHIPPED catalog in one
// place and asserting the loader refuses it, so a rule that cannot fail is visible as a passing
// mutation.

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// shippedDoc decodes the embedded matrix.json into a generic document a test can mutate.
func shippedDoc(t *testing.T) map[string]any {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal(matrixJSON, &doc); err != nil {
		t.Fatalf("decode embedded matrix.json: %v", err)
	}
	return doc
}

// engine0 returns the first engine entry of a generic document.
func engine0(t *testing.T, doc map[string]any) map[string]any {
	t.Helper()
	engines, ok := doc["engines"].([]any)
	if !ok || len(engines) == 0 {
		t.Fatal("matrix.json has no engines array")
	}
	e, ok := engines[0].(map[string]any)
	if !ok {
		t.Fatal("engines[0] is not an object")
	}
	return e
}

// minor0 returns the first minor entry of an engine.
func minor0(t *testing.T, e map[string]any) map[string]any {
	t.Helper()
	minors, ok := e["minors"].([]any)
	if !ok || len(minors) == 0 {
		t.Fatal("engine has no minors")
	}
	m, ok := minors[0].(map[string]any)
	if !ok {
		t.Fatal("minors[0] is not an object")
	}
	return m
}

// reparse encodes a mutated document and runs it through the loader.
func reparse(t *testing.T, doc map[string]any) error {
	t.Helper()
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	_, err = parseMatrix(raw)
	return err
}

func TestEngineCatalogShippedContent(t *testing.T) {
	m := MustLoad()
	c, err := m.OpenTofu()
	if err != nil {
		t.Fatal(err)
	}
	if c.Default != "1.13.11" {
		t.Errorf("default = %q, want 1.13.11 (what P1 baked)", c.Default)
	}
	if got := c.Baked(); !reflect.DeepEqual(got, []string{"1.13.11"}) {
		t.Errorf("Baked() = %v, want [1.13.11]", got)
	}
	if got := c.Supported(); !reflect.DeepEqual(got, []string{"1.13.11"}) {
		t.Errorf("Supported() = %v, want [1.13.11]", got)
	}
	if len(c.Deny) != 0 || len(c.Flagged) != 0 {
		t.Errorf("deny and flagged ship empty (§1.3); got %d deny, %d flagged", len(c.Deny), len(c.Flagged))
	}
	if last := c.Minors[len(c.Minors)-1].Minor; last != "1.6" {
		t.Errorf("oldest listed minor = %s, want 1.6 (the first OpenTofu minor)", last)
	}
	for _, mn := range c.Minors {
		if strings.Contains(mn.Latest, "x") {
			t.Errorf("minor %s carries a placeholder latest %q", mn.Minor, mn.Latest)
		}
	}
}

func TestEngineCatalogMethods(t *testing.T) {
	c := EngineCatalog{
		ID:      "opentofu",
		Default: "1.13.11",
		Minors: []EngineMinor{
			{Minor: "1.13", Latest: "1.13.11", SupportEnds: "2027-08-01", Supported: true, Baked: true},
			{Minor: "1.12", Latest: "1.12.13", SupportEnds: "2027-02-01"},
		},
		Deny:    []EngineRule{{Versions: "= 1.12.2", Reason: "broken"}, {Versions: ">= 1.12.0, < 1.12.2", Reason: "also broken"}},
		Flagged: []EngineRule{{Versions: "~> 1.12.5", Reason: "a"}, {Versions: "1.12.7", Reason: "b"}},
	}
	if mn, ok := c.Minor("1.12.4"); !ok || mn.Minor != "1.12" {
		t.Errorf("Minor(1.12.4) = %+v, %v", mn, ok)
	}
	if mn, ok := c.Minor("v1.13.0"); !ok || mn.Minor != "1.13" {
		t.Errorf("Minor(v1.13.0) = %+v, %v", mn, ok)
	}
	if _, ok := c.Minor("1.14.0"); ok {
		t.Error("Minor(1.14.0) found an unlisted minor")
	}
	if _, ok := c.Minor("1.13"); ok {
		t.Error("Minor(1.13) accepted a non-exact version")
	}
	for v, want := range map[string]string{"1.12.2": "= 1.12.2", "1.12.0": ">= 1.12.0, < 1.12.2", "1.12.1": ">= 1.12.0, < 1.12.2", "1.12.3": "", "1.13.11": ""} {
		r, ok := c.Denied(v)
		if (want != "") != ok || r.Versions != want {
			t.Errorf("Denied(%s) = %q, %v; want %q", v, r.Versions, ok, want)
		}
	}
	for v, want := range map[string]int{"1.12.4": 0, "1.12.5": 1, "1.12.7": 2, "1.12.13": 1, "1.13.0": 0} {
		if got := len(c.FlaggedFor(v)); got != want {
			t.Errorf("len(FlaggedFor(%s)) = %d, want %d", v, got, want)
		}
	}
}

func TestConstraintMatches(t *testing.T) {
	cases := []struct {
		c, v string
		want bool
	}{
		{"= 1.2.3", "1.2.3", true},
		{"1.2.3", "1.2.3", true},
		{"= 1.2.3", "1.2.4", false},
		{"!= 1.2.3", "1.2.4", true},
		{"> 1.2.3", "1.2.3", false},
		{"< 1.10.0", "1.9.9", true},
		{"<= 1.2", "1.2.0", true},
		{"~> 1.2.3", "1.2.9", true},
		{"~> 1.2.3", "1.3.0", false},
		{"~> 1.2", "1.9.0", true},
		{"~> 1.2", "2.0.0", false},
		{"~> 1", "1.9.0", true},
		{"~> 1", "2.0.0", false},
		{">= 1.2.0, < 1.2.4", "1.2.4", false},
		{"garbage", "1.2.3", false},
		{"= 1.2.3", "not-a-version", false},
	}
	for _, tc := range cases {
		if got := constraintMatches(tc.c, tc.v); got != tc.want {
			t.Errorf("constraintMatches(%q, %q) = %v, want %v", tc.c, tc.v, got, tc.want)
		}
	}
}

// TestEngineCatalogLoaderRules mutates the shipped catalog one field at a time and asserts the
// loader refuses each, naming the rule it broke.
func TestEngineCatalogLoaderRules(t *testing.T) {
	if err := reparse(t, shippedDoc(t)); err != nil {
		t.Fatalf("the shipped matrix must load (control): %v", err)
	}
	cases := []struct {
		name   string
		mutate func(t *testing.T, doc map[string]any)
		want   string
	}{
		{"second engine family", func(t *testing.T, doc map[string]any) {
			doc["engines"] = append(doc["engines"].([]any), map[string]any{"id": "terraform"})
		}, "exactly one engine"},
		{"non-opentofu id", func(t *testing.T, doc map[string]any) { engine0(t, doc)["id"] = "terraform" }, "exactly one engine"},
		{"inexact default", func(t *testing.T, doc map[string]any) { engine0(t, doc)["default"] = "1.13" }, "not an exact"},
		{"default not a baked latest", func(t *testing.T, doc map[string]any) { engine0(t, doc)["default"] = "1.12.13" }, "not the latest of a supported, baked minor"},
		{"duplicate minor", func(t *testing.T, doc map[string]any) {
			e := engine0(t, doc)
			e["minors"] = append(e["minors"].([]any), minor0(t, e))
		}, "listed twice"},
		{"unsorted minors", func(t *testing.T, doc map[string]any) {
			e := engine0(t, doc)
			ms := e["minors"].([]any)
			ms[0], ms[1] = ms[1], ms[0]
		}, "sorted newest first"},
		{"latest outside its minor", func(t *testing.T, doc map[string]any) { minor0(t, engine0(t, doc))["latest"] = "1.12.1" }, "inside the minor"},
		{"support_ends not a date", func(t *testing.T, doc map[string]any) { minor0(t, engine0(t, doc))["support_ends"] = "August 2027" }, "ISO date"},
		{"supported but not baked", func(t *testing.T, doc map[string]any) { minor0(t, engine0(t, doc))["baked"] = false }, "supported but not baked"},
		{"baked but not supported", func(t *testing.T, doc map[string]any) {
			e := engine0(t, doc)
			e["minors"].([]any)[1].(map[string]any)["baked"] = true
		}, "baked but not supported"},
		{"default denied", func(t *testing.T, doc map[string]any) {
			engine0(t, doc)["deny"] = []any{map[string]any{"versions": "= 1.13.11", "reason": "broken"}}
		}, "denied"},
		{"unparseable deny constraint", func(t *testing.T, doc map[string]any) {
			engine0(t, doc)["deny"] = []any{map[string]any{"versions": "around 1.2", "reason": "x"}}
		}, "not a version constraint"},
		{"flagged rule without reason", func(t *testing.T, doc map[string]any) {
			engine0(t, doc)["flagged"] = []any{map[string]any{"versions": "= 1.2.3"}}
		}, "no reason"},
		{"verify method", func(t *testing.T, doc map[string]any) {
			engine0(t, doc)["verify"].(map[string]any)["method"] = "sha256"
		}, "cosign-keyless"},
		{"default differs from the tofu coupling", func(t *testing.T, doc map[string]any) {
			for _, sc := range doc["static_couplings"].([]any) {
				if c := sc.(map[string]any); c["id"] == "tofu" {
					c["value"] = "1.13.10"
				}
			}
		}, "static_couplings[tofu]"},
		{"no minors", func(t *testing.T, doc map[string]any) { engine0(t, doc)["minors"] = []any{} }, "no minors"},
		{"minor not MAJOR.MINOR", func(t *testing.T, doc map[string]any) { minor0(t, engine0(t, doc))["minor"] = "1" }, "not MAJOR.MINOR"},
		{"no supported minor", func(t *testing.T, doc map[string]any) {
			m := minor0(t, engine0(t, doc))
			m["supported"], m["baked"] = false, false
		}, "no minor is supported"},
		{"verify identity missing", func(t *testing.T, doc map[string]any) {
			engine0(t, doc)["verify"].(map[string]any)["certificate_oidc_issuer"] = ""
		}, "missing its identity prefix"},
		{"no release base url", func(t *testing.T, doc map[string]any) { engine0(t, doc)["release_base_url"] = "" }, "release_base_url"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := shippedDoc(t)
			tc.mutate(t, doc)
			err := reparse(t, doc)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("loader error = %v, want one containing %q", err, tc.want)
			}
		})
	}
}

func TestEngineCatalogMissingAndMalformed(t *testing.T) {
	if _, err := (&Matrix{}).OpenTofu(); err == nil {
		t.Error("OpenTofu() on a matrix with no engines returned no error")
	}
	if _, err := parseMatrix([]byte("{not json")); err == nil || !strings.Contains(err.Error(), "parse") {
		t.Errorf("parseMatrix(malformed) = %v, want a parse error", err)
	}
}
