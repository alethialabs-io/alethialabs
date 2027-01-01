// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package secretscan flags a PLAIN environment variable whose value looks like a secret (#10684).
//
// A plain variable is stored in the design, the config snapshot, plans and exports, so a key pasted
// into one is exposed everywhere the design goes. The remedy is a secret environment variable, whose
// value goes straight to the cloud's secret store and whose design entry is only a reference.
//
// The rules are one JSON file, patterns.json, shared with the console (the editor, the server
// validator, the MCP design tools), so every surface flags the same values. A Finding says WHAT was
// matched (a label) and never carries the value. Detection is best effort: a miss changes nothing and
// the warning claims no more than it found. False positives are bounded by the negative cases in the
// same file, which every implementation must pass.
package secretscan

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

//go:embed patterns.json
var patternsJSON []byte

// Finding is one flagged variable: which rule matched and what it is called. It never holds the value.
type Finding struct {
	// Rule is the pattern id from patterns.json.
	Rule string `json:"rule"`
	// Label is what matched, for a sentence: "an AWS access key id".
	Label string `json:"label"`
}

type valuePattern struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Pattern string `json:"pattern"`
	Flags   string `json:"flags"`
	re      *regexp.Regexp
}

type nameRule struct {
	ID                string `json:"id"`
	Label             string `json:"label"`
	NamePattern       string `json:"name_pattern"`
	NameFlags         string `json:"name_flags"`
	MinValueLength    int    `json:"min_value_length"`
	IgnoreValue       string `json:"ignore_value_pattern"`
	IgnoreValueFlags  string `json:"ignore_value_flags"`
	name, ignoreValue *regexp.Regexp
}

// Case is one shared example: a variable and the rule it must (or, with Match nil, must not) trip.
type Case struct {
	Name  string   `json:"name"`
	Parts []string `json:"parts"`
	Match *string  `json:"match"`
}

type rules struct {
	ValuePatterns []*valuePattern `json:"value_patterns"`
	NameRule      *nameRule       `json:"name_rule"`
	Cases         []Case          `json:"cases"`
}

var loaded = mustLoad(patternsJSON)

// compile turns a shared pattern into a Go regexp; flag "i" is case-insensitive.
func compile(pattern, flags string) (*regexp.Regexp, error) {
	switch flags {
	case "":
		return regexp.Compile(pattern)
	case "i":
		return regexp.Compile("(?i)" + pattern)
	}
	return nil, fmt.Errorf("unsupported flags %q", flags)
}

// mustLoad parses and compiles the embedded rules; a broken file is a build-time bug.
func mustLoad(b []byte) *rules {
	var r rules
	if err := json.Unmarshal(b, &r); err != nil {
		panic(fmt.Sprintf("secretscan: patterns.json: %v", err))
	}
	for _, p := range r.ValuePatterns {
		re, err := compile(p.Pattern, p.Flags)
		if err != nil {
			panic(fmt.Sprintf("secretscan: pattern %s: %v", p.ID, err))
		}
		p.re = re
	}
	n := r.NameRule
	var err error
	if n.name, err = compile(n.NamePattern, n.NameFlags); err != nil {
		panic(fmt.Sprintf("secretscan: name rule: %v", err))
	}
	if n.ignoreValue, err = compile(n.IgnoreValue, n.IgnoreValueFlags); err != nil {
		panic(fmt.Sprintf("secretscan: ignore rule: %v", err))
	}
	return &r
}

// ScanEnv reports whether a plain environment variable looks like it holds a secret: first by the
// value's shape, then by its name. ok is false when nothing matched.
func ScanEnv(name, value string) (Finding, bool) {
	for _, p := range loaded.ValuePatterns {
		if p.re.MatchString(value) {
			return Finding{Rule: p.ID, Label: p.Label}, true
		}
	}
	n := loaded.NameRule
	if n.name.MatchString(name) && len(value) >= n.MinValueLength && !n.ignoreValue.MatchString(value) {
		return Finding{Rule: n.ID, Label: n.Label}, true
	}
	return Finding{}, false
}

// Cases returns the shared examples, for tests.
func Cases() []Case { return loaded.Cases }

// Warning is the sentence every surface shows for a finding: where, what matched, and the remedy. It
// never includes the value.
func Warning(service, variable string, f Finding) string {
	return fmt.Sprintf("service %q: the plain environment variable %s looks like %s. A plain variable is stored in the design, plans and exports; make it a secret variable so only a reference is stored.", service, variable, f.Label)
}

// ServiceWarnings returns one Warning per plain environment variable of the services that looks like a
// secret, in design order. Nothing for a design with none.
func ServiceWarnings(services []types.ProjectServiceConfig) []string {
	var out []string
	for _, s := range services {
		for _, e := range s.Env {
			if f, ok := ScanEnv(e.Name, e.Value); ok {
				out = append(out, Warning(s.Name, e.Name, f))
			}
		}
	}
	return out
}
