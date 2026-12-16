// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"sort"
)

// denominatorFile is the committed list of runnable commands.
//
//go:embed denominator.json
var denominatorFile []byte

// DenominatorSchema is the schema id of denominator.json.
const DenominatorSchema = "alethia.cli-matrix-denominator/v1"

// Denominator returns the committed list of runnable commands, each with the root's name, sorted.
func Denominator() ([]string, error) {
	var doc struct {
		Schema   string   `json:"schema"`
		Commands []string `json:"commands"`
	}
	if err := json.Unmarshal(denominatorFile, &doc); err != nil {
		return nil, fmt.Errorf("denominator.json: %w", err)
	}
	if doc.Schema != DenominatorSchema {
		return nil, fmt.Errorf("denominator.json: schema %q, want %q", doc.Schema, DenominatorSchema)
	}
	if len(doc.Commands) == 0 {
		return nil, fmt.Errorf("denominator.json lists no command")
	}
	out := append([]string{}, doc.Commands...)
	sort.Strings(out)
	return out, nil
}

// Diff returns what want lists and got does not, and what got lists and want does not.
func Diff(want, got []string) (missing, extra []string) {
	in := func(list []string) map[string]bool {
		m := map[string]bool{}
		for _, s := range list {
			m[s] = true
		}
		return m
	}
	w, g := in(want), in(got)
	for _, s := range want {
		if !g[s] {
			missing = append(missing, s)
		}
	}
	for _, s := range got {
		if !w[s] {
			extra = append(extra, s)
		}
	}
	return missing, extra
}

// Result is one case with what its runs showed.
type Result struct {
	Case       Case        `json:"case"`
	Outcomes   []Outcome   `json:"outcomes"`
	Violations []Violation `json:"violations"`
}

// Report is a whole run of the matrix: what the scorecard and the nightly summary read.
type Report struct {
	Schema    string    `json:"schema"`
	Substrate Substrate `json:"substrate"`
	Census    Census    `json:"census"`
	// Passing is the number of cases with no violation.
	Passing int `json:"passing"`
	// CommandsClean is the number of commands none of whose cases broke the contract.
	CommandsClean int         `json:"commands_clean"`
	Unexpected    []Violation `json:"unexpected"`
	Stale         []Known     `json:"stale"`
	Results       []Result    `json:"results"`
}

// ReportSchema is the schema id of a report.
const ReportSchema = "alethia.cli-matrix-report/v1"

// clipOutput bounds a stream kept in a report, so the file stays readable at two thousand cases.
func clipOutput(s string) string {
	const limit = 2048
	if len(s) > limit {
		return s[:limit] + fmt.Sprintf("… (%d bytes)", len(s))
	}
	return s
}

// NewReport assembles a report from the results, the census and the reconcile verdict.
func NewReport(substrate Substrate, census Census, results []Result, unexpected []Violation, stale []Known) Report {
	r := Report{Schema: ReportSchema, Substrate: substrate, Census: census, Unexpected: unexpected, Stale: stale}
	dirty := map[string]bool{}
	commands := map[string]bool{}
	for _, res := range results {
		commands[res.Case.Command] = true
		if len(res.Violations) == 0 {
			r.Passing++
		} else {
			dirty[res.Case.Command] = true
		}
		kept := res
		kept.Outcomes = nil
		for _, o := range res.Outcomes {
			o.Stdout, o.Stderr = clipOutput(o.Stdout), clipOutput(o.Stderr)
			kept.Outcomes = append(kept.Outcomes, o)
		}
		r.Results = append(r.Results, kept)
	}
	r.CommandsClean = len(commands) - len(dirty)
	if r.Unexpected == nil {
		r.Unexpected = []Violation{}
	}
	if r.Stale == nil {
		r.Stale = []Known{}
	}
	return r
}

// Write writes the report as indented JSON.
func (r Report) Write(path string) error {
	b, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(b, '\n'), 0o644)
}

// CaseFile is a generated case list written for another process to run: substrate 2 reads it,
// because only the cmd package can build the cobra tree the cases are generated from.
type CaseFile struct {
	Schema string `json:"schema"`
	Census Census `json:"census"`
	Cases  []Case `json:"cases"`
}

// CaseFileSchema is the schema id of a case file.
const CaseFileSchema = "alethia.cli-matrix-cases/v1"

// ReadCaseFile reads a case file and refuses one of another schema or with no case.
func ReadCaseFile(path string) (CaseFile, error) {
	var f CaseFile
	b, err := os.ReadFile(path)
	if err != nil {
		return f, err
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return f, fmt.Errorf("%s: %w", path, err)
	}
	if f.Schema != CaseFileSchema {
		return f, fmt.Errorf("%s: schema %q, want %q", path, f.Schema, CaseFileSchema)
	}
	if len(f.Cases) == 0 {
		return f, fmt.Errorf("%s holds no case", path)
	}
	return f, nil
}
