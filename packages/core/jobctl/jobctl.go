// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package jobctl carries the runner's structured job progress from the work to the job log: which
// phase a job is in (S6) and how far an apply has got, resource by resource (S8).
//
// The work (a provisioner stage) may run in a re-executed, sandboxed child whose only channel to
// the runner is its stdout. So progress travels on that stdout as CONTROL LINES: one line, starting
// with the record separator byte and a fixed tag, never shown to anyone. The runner's job logger
// takes them out of the customer's log (Writer), and turns them into
//
//   - a phase marker on the job's SYSTEM stream: `::phase <slug> <RFC 3339 UTC time>`, and a final
//     `::phase end <time> <outcome>` written exactly once by the runner itself;
//   - a PROCESSING merge of `execution_metadata.apply_result` (the Changes tab's apply states).
//
// A control line is TRUSTED FOR DISPLAY ONLY. The child also prints the untrusted output of the
// customer's IaC, which could print a line that looks like one; the worst such a line can do is
// mislabel that same job's phases or apply states, which the job's log and its state still show
// truthfully. Nothing here decides anything about a job's outcome, and Parse refuses anything that
// is not exactly the shape below.
package jobctl

import (
	"encoding/json"
	"strings"
	"time"
)

// Prefix opens every control line: an ASCII record separator, which no tool prints in a log line,
// and a tag naming this protocol.
const Prefix = "\x1eALETHIA-CTL "

// MaxControlLine bounds one control line. A longer line is not a control line and is passed through
// to the log like any other text; an apply record is cut well below this (MaxApplyResources).
const MaxControlLine = 1 << 20

// The control kinds.
const (
	KindPhase       = "phase"
	KindApplyResult = "apply_result"
)

// The phase slugs, in the order a job passes through them. A job need not pass through all of them
// (a plan has no apply; a scan has neither).
const (
	PhasePrepare   = "prepare"
	PhasePlan      = "plan"
	PhaseVerify    = "verify"
	PhaseApply     = "apply"
	PhaseConfigure = "configure"
	PhaseEnd       = "end"
)

// phaseSlugs is every slug a control line may name. `end` is not among them: only the runner writes
// the end marker (Marker cannot be asked for it through a control line).
var phaseSlugs = map[string]bool{
	PhasePrepare: true, PhasePlan: true, PhaseVerify: true, PhaseApply: true, PhaseConfigure: true,
}

// The outcomes an end marker names.
var outcomes = map[string]bool{"succeeded": true, "failed": true, "cancelled": true}

// StageSlug maps a provisioner stage (the telemetry stage names in RunDeployV2) to the phase it
// belongs to; "" for a stage that is not a phase of its own. The cluster configuration stages after
// the apply are one phase, because to a reader they are one step: making the cluster usable.
func StageSlug(stage string) string {
	switch stage {
	case "plan":
		return PhasePlan
	case "verify_gate":
		return PhaseVerify
	case "apply":
		return PhaseApply
	case "kube_configure", "argocd", "karpenter", "addons":
		return PhaseConfigure
	default:
		return ""
	}
}

// Note tells fn that the work entered phase slug: the provisioner's hook (DeployParams.Phase and
// its kin), which the runner turns into a control line. Nothing happens for a nil hook or a slug
// that is not a phase (a stage with no phase of its own maps to "").
func Note(fn func(string), slug string) {
	if fn != nil && phaseSlugs[slug] {
		fn(slug)
	}
}

// Control is one parsed control line.
type Control struct {
	Kind string
	// Phase and At are set for a KindPhase line.
	Phase string
	At    time.Time
	// ApplyResult is set for a KindApplyResult line: one JSON object, as the recorder wrote it.
	ApplyResult json.RawMessage
}

// PhaseLine is the control line that says the work entered phase `slug` at `at`. "" for a slug that
// is not a phase, so a typo cannot reach the log as a marker.
func PhaseLine(slug string, at time.Time) string {
	if !phaseSlugs[slug] {
		return ""
	}
	return Prefix + KindPhase + " " + slug + " " + at.UTC().Format(time.RFC3339Nano) + "\n"
}

// ApplyResultLine is the control line carrying one apply record. "" when doc is not a single-line
// JSON object or would make the line too long.
func ApplyResultLine(doc []byte) string {
	line := Prefix + KindApplyResult + " " + string(doc)
	if len(line) >= MaxControlLine || strings.ContainsAny(string(doc), "\r\n") || !isObject(doc) {
		return ""
	}
	return line + "\n"
}

// isObject reports whether doc is one valid JSON object.
func isObject(doc []byte) bool {
	var v map[string]json.RawMessage
	return json.Unmarshal(doc, &v) == nil
}

// Parse reads one line (without its newline) as a control line. False for anything else: plain log
// text, an unknown kind, an unknown phase, a time that does not parse, or a record that is not one
// JSON object.
func Parse(line string) (Control, bool) {
	rest, ok := strings.CutPrefix(line, Prefix)
	if !ok || len(line) >= MaxControlLine {
		return Control{}, false
	}
	kind, body, _ := strings.Cut(rest, " ")
	switch kind {
	case KindPhase:
		slug, ts, found := strings.Cut(body, " ")
		if !found || !phaseSlugs[slug] {
			return Control{}, false
		}
		at, err := time.Parse(time.RFC3339Nano, ts)
		if err != nil {
			return Control{}, false
		}
		return Control{Kind: KindPhase, Phase: slug, At: at.UTC()}, true
	case KindApplyResult:
		if !isObject([]byte(body)) {
			return Control{}, false
		}
		return Control{Kind: KindApplyResult, ApplyResult: json.RawMessage(body)}, true
	default:
		return Control{}, false
	}
}

// Marker is the SYSTEM-stream line marking the start of phase `slug`. "" for a slug that is not a
// phase.
func Marker(slug string, at time.Time) string {
	if !phaseSlugs[slug] {
		return ""
	}
	return "::phase " + slug + " " + at.UTC().Format(time.RFC3339Nano) + "\n"
}

// EndMarker is the SYSTEM-stream line closing the last phase, naming how the job ended. An outcome
// that is not one of succeeded, failed or cancelled is written as failed: an end marker that says
// nothing true is worse than one that errs towards "look at this".
func EndMarker(outcome string, at time.Time) string {
	if !outcomes[outcome] {
		outcome = "failed"
	}
	return "::phase " + PhaseEnd + " " + at.UTC().Format(time.RFC3339Nano) + " " + outcome + "\n"
}
