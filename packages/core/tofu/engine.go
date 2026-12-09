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

// Engine is the OpenTofu engine one run resolved and ran: the version the deciding step asked for,
// the version Alethia chose to run (after the ratchet), the version the binary itself reports, where
// the binary came from, and why (IAC-P2d, docs/design/iac-engine-selection.md §2.5).
//
// The runner writes it, unsigned, to the job's execution_metadata.iac_engine (from
// provisioner.PlanResult.Engine), and the signed evidence receipt carries Requested, Resolved and
// Reason (verify.Receipt's tofu_version_requested / _resolved / _reason). Every P0 field keeps its
// JSON name.
type Engine struct {
	// Requested is the version the resolver's deciding step yielded (Resolution.Requested): the
	// pin, the .opentofu-version, the module's constraint, the default, the held engine, or the
	// plan's engine. On the runner's own infra path it is the version that path was given.
	Requested string `json:"requested"`
	// Resolved is the version this run uses (Resolution.Resolved): Requested, or the engine that
	// last applied the environment when the ratchet raised it. ensureBinary only ever returns a
	// binary for exactly this version.
	Resolved string `json:"resolved,omitempty"`
	// Ran is the version the binary reports. Empty when it could not be read; LogLine then warns.
	Ran string `json:"ran,omitempty"`
	// Path is the binary terraform-exec and the state-writing commands exec.
	// It stays out of the serialized form: a host path is not something the job page needs.
	Path string `json:"-"`
	// Source says where Path came from: EngineSourceBaked, EngineSourcePath, EngineSourceCache or
	// EngineSourceDownload.
	Source string `json:"source"`
	// Step is the deciding step (Resolution.Step). Empty on the runner's own infra path, which
	// is not an environment and is not resolved.
	Step string `json:"step,omitempty"`
	// Reason is the one-line why (Resolution.Reason).
	Reason string `json:"reason,omitempty"`
	// Raised is true when the ratchet moved Requested up to the engine that last applied the
	// environment.
	Raised bool `json:"raised,omitempty"`
	// Warnings are the resolver's non-blocking findings about this engine.
	Warnings []EngineWarning `json:"warnings,omitempty"`
}

// Where an Engine's binary came from.
const (
	// EngineSourceBaked is a binary the runner image carries under the engine directory
	// ($ALETHIA_ENGINE_DIR/<version>/tofu).
	EngineSourceBaked = "baked"
	// EngineSourcePath is a `tofu` on PATH whose version is exactly the one resolved (CI's
	// setup-opentofu, a native dev runner, the image's default symlink).
	EngineSourcePath = "path"
	// EngineSourceCache is a binary in the runner's engine cache
	// ($ALETHIA_ENGINE_CACHE_DIR/<version>/tofu).
	EngineSourceCache = "cache"
	// EngineSourceDownload is a binary fetched and verified for this run (the download unit,
	// IAC-P2e).
	EngineSourceDownload = "download"
)

// target is the version the binary must be: Resolved, or Requested for an Engine built without
// a resolution.
func (e Engine) target() string {
	if e.Resolved != "" {
		return e.Resolved
	}
	return e.Requested
}

// Matches reports whether the binary that will run reports the version that was resolved. An
// unknown Ran never matches: "we could not tell" is not evidence of a match.
func (e Engine) Matches() bool {
	return e.Ran != "" && SameVersion(e.target(), e.Ran)
}

// LogLine is the one job-log line that states the engine for this run: what was asked for, what
// runs, where it came from and why. A binary that reports another version than the one resolved,
// or none, is a warning naming both, because the probe is the evidence.
func (e Engine) LogLine() string {
	if e.Matches() {
		line := fmt.Sprintf("OpenTofu engine: requested %s, running %s (%s)", e.Requested, e.Ran, e.Source)
		if e.Reason != "" {
			line += " — " + e.Reason
		}
		return line
	}
	ran := e.Ran
	if ran == "" {
		ran = "unknown"
	}
	return fmt.Sprintf("Warning: OpenTofu engine: resolved %s, but the %s binary reports %s", e.target(), e.Source, ran)
}

// WarningLines are the job-log lines for the resolver's findings: "Warning: …" for a warning,
// "Notice: …" for a notice.
func (e Engine) WarningLines() []string {
	out := make([]string, 0, len(e.Warnings))
	for _, w := range e.Warnings {
		prefix := "Warning: "
		if w.Level == LevelNotice {
			prefix = "Notice: "
		}
		out = append(out, prefix+w.Message)
	}
	return out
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
