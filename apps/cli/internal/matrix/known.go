// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// Known is one violation substrate 1 already shows, listed because it is a filed finding.
type Known struct {
	// Command is the command's path without the root's name, or "*" for every command.
	Command string `json:"command"`
	// Class is the case class, or "*" for every class.
	Class Class `json:"class"`
	// Rule is the clause broken.
	Rule Rule `json:"rule"`
	// Finding is the finding's id in test/exercise/cli/findings.jsonl.
	Finding string `json:"finding"`
}

// knownFile is the list, as committed.
//
//go:embed known.json
var knownFile []byte

// knownDoc is the file's shape.
type knownDoc struct {
	Schema string  `json:"schema"`
	Known  []Known `json:"known"`
}

// KnownSchema is the schema id of known.json.
const KnownSchema = "alethia.cli-matrix-known/v1"

// LoadKnown reads known.json.
func LoadKnown() ([]Known, error) {
	return parseKnown(knownFile)
}

// parseKnown reads a known list and refuses an entry that cannot match anything.
func parseKnown(b []byte) ([]Known, error) {
	var doc knownDoc
	if err := json.Unmarshal(b, &doc); err != nil {
		return nil, fmt.Errorf("known.json: %w", err)
	}
	if doc.Schema != KnownSchema {
		return nil, fmt.Errorf("known.json: schema %q, want %q", doc.Schema, KnownSchema)
	}
	seen := map[string]bool{}
	for _, k := range doc.Known {
		if k.Command == "" || k.Class == "" || k.Rule == "" || k.Finding == "" {
			return nil, fmt.Errorf("known.json: an entry is missing a field: %+v", k)
		}
		key := k.Command + "\x00" + string(k.Class) + "\x00" + string(k.Rule)
		if seen[key] {
			return nil, fmt.Errorf("known.json: %s / %s / %s is listed twice", k.Command, k.Class, k.Rule)
		}
		seen[key] = true
	}
	return doc.Known, nil
}

// matches reports whether a known entry covers a violation.
func (k Known) matches(v Violation) bool {
	return (k.Command == "*" || k.Command == v.Command) && (k.Class == "*" || k.Class == v.Class) && k.Rule == v.Rule
}

// Reconcile splits violations into the ones no known entry covers, and returns the known entries no
// violation matched. Both are failures: the first is a new defect, the second a fixed one whose
// entry, and finding, must be closed.
func Reconcile(vs []Violation, known []Known) (unexpected []Violation, stale []Known) {
	used := make([]bool, len(known))
	for _, v := range vs {
		covered := false
		for i, k := range known {
			if k.matches(v) {
				used[i], covered = true, true
			}
		}
		if !covered {
			unexpected = append(unexpected, v)
		}
	}
	for i, k := range known {
		if !used[i] {
			stale = append(stale, k)
		}
	}
	return unexpected, stale
}

// Summary groups violations by command, class and rule, one line each with a count, sorted: the
// shape a known.json entry takes.
func Summary(vs []Violation) []string {
	counts := map[string]int{}
	example := map[string]string{}
	for _, v := range vs {
		key := fmt.Sprintf("%s | %s | %s", v.Command, v.Class, v.Rule)
		counts[key]++
		if _, ok := example[key]; !ok {
			example[key] = v.String()
		}
	}
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, fmt.Sprintf("%s | x%d | %s", k, counts[k], strings.ReplaceAll(example[k], "\n", " ")))
	}
	return out
}
