// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"io"
)

// planStateMaxBytes bounds how much of a plan file's embedded state PlanFileEngine reads. The
// version is near the top of the document; the bound only stops a huge state from being read
// whole for one field.
const planStateMaxBytes = 64 << 20

// PlanFileEngine returns the OpenTofu release that wrote a saved plan file (`tofu plan -out`).
//
// A plan file is a zip archive. Its `tfstate` member is the prior state snapshot, which OpenTofu
// writes with the running release in `terraform_version` (statefile.Write always records the
// current version), so it names the release that produced the plan. That is the release the apply
// must run: OpenTofu refuses to apply a plan written by another release (§2.5 of
// docs/design/iac-engine-selection.md).
//
// It errors on a file that is not such an archive, for example an encrypted plan. The caller then
// falls back to resolving the engine, and OpenTofu's own refusal still guards a mismatch.
func PlanFileEngine(planFile string) (string, error) {
	zr, err := zip.OpenReader(planFile)
	if err != nil {
		return "", fmt.Errorf("the plan file is not a readable OpenTofu plan archive: %w", err)
	}
	defer func() { _ = zr.Close() }()
	for _, f := range zr.File {
		if f.Name != "tfstate" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return "", fmt.Errorf("opening the plan's state snapshot: %w", err)
		}
		defer rc.Close()
		var st struct {
			TerraformVersion string `json:"terraform_version"`
		}
		if err := json.NewDecoder(io.LimitReader(rc, planStateMaxBytes)).Decode(&st); err != nil {
			return "", fmt.Errorf("reading the plan's state snapshot: %w", err)
		}
		v, _, ok := parseExact(st.TerraformVersion)
		if !ok {
			return "", fmt.Errorf("the plan's state snapshot records OpenTofu %q, which is not an exact version", st.TerraformVersion)
		}
		return v, nil
	}
	return "", fmt.Errorf("the plan file has no state snapshot to read its OpenTofu version from")
}
