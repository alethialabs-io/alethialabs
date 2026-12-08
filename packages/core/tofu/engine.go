// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// Engine is what ensureBinary resolved for one run: the OpenTofu version the caller asked for,
// the version of the binary that will actually run, and why the two differ when they do.
//
// It exists because the request and the run used to be silently different things (IAC-P0a,
// #9053): a project's `iac_version` reached NewTofuCLI, and ensureBinary then returned whatever
// `tofu` was on PATH — the runner image's baked engine — without looking at its version. Until
// per-version selection exists (P2 of the engine-version design), a mismatch is still NOT an
// error: the run continues on the baked engine, and Engine is how it says so: in the job log
// (LogLine) and in the job's unsigned execution_metadata (`iac_engine`, written by the runner
// from provisioner.PlanResult.Engine).
//
// It is deliberately NOT in the signed evidence receipt yet. Receipt verifiers released before
// a receipt grows new fields re-canonicalize the decoded struct, drop the unknown fields, and
// would report every new receipt as tampered; verifiers become forward-compatible first, then
// the receipt carries these values (see #9053 for the follow-up units).
type Engine struct {
	// Requested is the version the caller asked for (a project's `iac_version`, or
	// DefaultIaCVersion when it named none). It is recorded as requested, never honoured,
	// when the binary on PATH is a different version.
	Requested string `json:"requested"`
	// Ran is the version the resolved binary reports. Empty when the PATH binary's version
	// could not be read; Reason then says so.
	Ran string `json:"ran,omitempty"`
	// Path is the binary terraform-exec and the state-writing commands exec.
	// It stays out of the serialized form: a host path is not something the job page needs.
	Path string `json:"-"`
	// Source says where Path came from: EngineSourcePath, EngineSourceCache or
	// EngineSourceDownload.
	Source string `json:"source"`
	// Reason explains a Ran that is not Requested (or an unknown Ran). Empty when they match.
	Reason string `json:"reason,omitempty"`
}

// Where an Engine's binary came from.
const (
	// EngineSourcePath is a `tofu` already on PATH — on the hosted runner, the engine baked
	// into the image.
	EngineSourcePath = "path"
	// EngineSourceCache is a previously downloaded binary under ~/.alethia/bin, named by version.
	EngineSourceCache = "cache"
	// EngineSourceDownload is a binary fetched and SHA256-verified for this run.
	EngineSourceDownload = "download"
)

// Matches reports whether the engine that will run is the version that was requested. An
// unknown Ran never matches: "we could not tell" is not evidence of a match.
func (e Engine) Matches() bool {
	return e.Ran != "" && SameVersion(e.Requested, e.Ran)
}

// LogLine is the one job-log line that states the engine for this run. A match is an ordinary
// informational line; a mismatch or an unreadable version is a warning naming both values, so
// "requested X, ran Y" is visible in the job log rather than only in the receipt.
func (e Engine) LogLine() string {
	if e.Matches() {
		return fmt.Sprintf("OpenTofu engine: requested %s, running %s (%s)", e.Requested, e.Ran, e.Source)
	}
	ran := e.Ran
	if ran == "" {
		ran = "unknown"
	}
	return fmt.Sprintf("Warning: OpenTofu engine: requested %s, running %s — %s", e.Requested, ran, e.Reason)
}

// SameVersion reports whether two OpenTofu version strings name the same release, ignoring a
// leading "v" and surrounding whitespace ("v1.9.0" and "1.9.0" are the same engine). It is an
// exact comparison otherwise: "1.9" is not "1.9.0", because a receipt must not claim a match
// it cannot prove.
func SameVersion(a, b string) bool {
	na, nb := normalizeVersion(a), normalizeVersion(b)
	return na != "" && na == nb
}

// normalizeVersion trims whitespace and one leading "v".
func normalizeVersion(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

// mismatchReason is the Reason recorded when the PATH engine is not the requested version. It
// states the current behaviour (the baked engine runs), not a future one.
func mismatchReason(requested, ran string) string {
	return fmt.Sprintf("requested %s, ran %s: this runner runs the OpenTofu on its PATH (the engine baked into the runner image); per-version selection is not available yet, so the requested version was recorded, not honoured", requested, ran)
}

// unknownVersionReason is the Reason recorded when the PATH engine's version could not be read.
func unknownVersionReason(requested string, err error) string {
	return fmt.Sprintf("requested %s, but the version of the OpenTofu on PATH could not be read (%v); the run continues on it", requested, err)
}

// versionProbeTimeout bounds the `tofu version` call that reads the PATH engine's version. A
// healthy binary answers in milliseconds; the ceiling only stops a wedged binary from hanging a
// job at start-up.
const versionProbeTimeout = 30 * time.Second

// probeVersion reads the version a `tofu` binary reports. A seam so tests can answer without
// executing anything.
var probeVersion = defaultProbeVersion

// defaultProbeVersion runs `<path> version -json` and returns its terraform_version (OpenTofu
// keeps Terraform's field name). It falls back to the first line of the plain-text form
// ("OpenTofu v1.9.0") for a binary whose JSON output is unusable.
func defaultProbeVersion(ctx context.Context, path string) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, versionProbeTimeout)
	defer cancel()
	out, err := exec.CommandContext(probeCtx, path, "version", "-json").Output()
	if err != nil {
		return "", fmt.Errorf("%s version -json: %w", path, err)
	}
	return parseVersionOutput(out)
}

// parseVersionOutput extracts the engine version from `tofu version -json` output, or from the
// plain-text form's first line.
func parseVersionOutput(out []byte) (string, error) {
	var parsed struct {
		TerraformVersion string `json:"terraform_version"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &parsed); err == nil && parsed.TerraformVersion != "" {
		return normalizeVersion(parsed.TerraformVersion), nil
	}
	sc := bufio.NewScanner(bytes.NewReader(out))
	if sc.Scan() {
		for _, field := range strings.Fields(sc.Text()) {
			if strings.HasPrefix(field, "v") && len(field) > 1 && field[1] >= '0' && field[1] <= '9' {
				return normalizeVersion(field), nil
			}
		}
	}
	return "", fmt.Errorf("no version in tofu version output")
}
