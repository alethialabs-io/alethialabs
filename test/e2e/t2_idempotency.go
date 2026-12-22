// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

// The post-apply IDEMPOTENCY check: right after a successful apply, a real DETECT_DRIFT
// (refresh + plan over the deploy's own state) must find nothing to change. Azure Verified
// Modules require it of every module (SNFR7, "deploying the module twice over the top of
// itself"), Google's blueprint-test runs it as its `verify` stage, and for Alethia it is also a
// PRODUCT signal: a template that plans changes against the state it just wrote shows up for a
// customer as drift that nobody caused.
//
// It is not new that such resources exist. The committed day-2 soak summaries record them:
// aws 2026-08-28 (19, IAM roles and VPC route tables), hetzner 2026-08-25 (5, firewall apply_to
// and primary-IP assignee_id), azure 2026-08-25 (the vnet's inline subnets), gcp 2026-08-25
// (the GKE cluster's node_config/node_pool). The soak treats that list as a baseline and gates
// only on what drifts DURING its window (soakDriftDelta) — the right question for day-2, and
// the wrong one for the template: a perpetual diff never shows up as "new".
//
// So this check is a RATCHET over a committed ledger, demos/proofs/perpetual-diff-baseline.json:
// a drifted address the ledger does not list is NEW (the template regressed); a listed address
// that came back clean is CLEARED (shrink the ledger). It starts in `measure` mode — record, never
// fail — because the ledger is seeded from August measurements and must be confirmed per cloud
// before `enforce` can red a leg on it.

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
)

// idempotencyMode is ALETHIA_E2E_IDEMPOTENCY: off (the default), measure, or enforce.
type idempotencyMode string

const (
	idempotencyOff     idempotencyMode = "off"
	idempotencyMeasure idempotencyMode = "measure"
	idempotencyEnforce idempotencyMode = "enforce"
)

// parseIdempotencyMode reads the env value. Empty and the usual off-words are off; anything
// else unrecognised is an error, so a typo cannot silently disable the check.
func parseIdempotencyMode(raw string) (idempotencyMode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "off", "none", "0", "false":
		return idempotencyOff, nil
	case "measure":
		return idempotencyMeasure, nil
	case "enforce":
		return idempotencyEnforce, nil
	}
	return idempotencyOff, fmt.Errorf("ALETHIA_E2E_IDEMPOTENCY=%q: want off, measure or enforce", raw)
}

// perpetualDiffBaseline is the committed ledger: per cloud, the addresses known to plan a change
// right after a clean apply, each with the issue that tracks making it idempotent.
type perpetualDiffBaseline struct {
	Clouds map[string][]perpetualDiffEntry `json:"clouds"`
}

type perpetualDiffEntry struct {
	Address string `json:"address"`
	Issue   string `json:"issue,omitempty"`
	Note    string `json:"note,omitempty"`
}

// loadPerpetualDiffBaseline reads the ledger. A missing file is an EMPTY ledger (every drift is
// new); an unreadable one is an error, never an empty ledger, so a broken file cannot pass for
// "nothing known".
func loadPerpetualDiffBaseline(path string) (perpetualDiffBaseline, error) {
	var b perpetualDiffBaseline
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return perpetualDiffBaseline{Clouds: map[string][]perpetualDiffEntry{}}, nil
	}
	if err != nil {
		return b, err
	}
	if err := json.Unmarshal(raw, &b); err != nil {
		return b, fmt.Errorf("%s: %w", path, err)
	}
	if b.Clouds == nil {
		return b, fmt.Errorf("%s: no \"clouds\" object", path)
	}
	for cloud, entries := range b.Clouds {
		seen := map[string]bool{}
		for _, e := range entries {
			if strings.TrimSpace(e.Address) == "" {
				return b, fmt.Errorf("%s: %s has an entry with no address", path, cloud)
			}
			if seen[e.Address] {
				return b, fmt.Errorf("%s: %s lists %s twice", path, cloud, e.Address)
			}
			seen[e.Address] = true
		}
	}
	return b, nil
}

// IdempotencySummary is written to ALETHIA_E2E_IDEMPOTENCY_SUMMARY and folded into the proof
// bundle by capture-proof.sh.
type IdempotencySummary struct {
	Provider string              `json:"provider"`
	Mode     string              `json:"mode"`
	Measured bool                `json:"measured"`
	Drifted  []SoakDriftResource `json:"drifted"`
	// New are drifted addresses the ledger does not list: the template is not idempotent there.
	New []string `json:"new"`
	// Cleared are ledger addresses that came back clean: shrink the ledger.
	Cleared []string `json:"cleared"`
	Verdict string   `json:"verdict"`
}

// idempotencyCompare splits one post-apply drift read against the ledger for one cloud.
func idempotencyCompare(cloud string, drifted []SoakDriftResource, b perpetualDiffBaseline) (newAddrs, cleared []string) {
	known := map[string]bool{}
	for _, e := range b.Clouds[cloud] {
		known[e.Address] = true
	}
	seen := map[string]bool{}
	for _, d := range drifted {
		seen[d.Address] = true
		if !known[d.Address] {
			newAddrs = append(newAddrs, d.Address)
		}
	}
	for addr := range known {
		if !seen[addr] {
			cleared = append(cleared, addr)
		}
	}
	sort.Strings(newAddrs)
	sort.Strings(cleared)
	return newAddrs, cleared
}

// idempotencyVerdict is the one-line verdict for the summary and the bundle.
func idempotencyVerdict(s IdempotencySummary) string {
	switch {
	case !s.Measured:
		return "idempotency: not measured"
	case len(s.New) == 0 && len(s.Drifted) == 0:
		return "idempotency: PASS — a re-plan right after apply changes nothing"
	case len(s.New) == 0:
		return fmt.Sprintf("idempotency: PASS (ratchet) — %d known perpetual diff(s), none new; %d cleared", len(s.Drifted), len(s.Cleared))
	case s.Mode == string(idempotencyEnforce):
		return fmt.Sprintf("idempotency: FAIL — %d resource(s) plan a change right after apply: %s", len(s.New), strings.Join(s.New, ", "))
	}
	return fmt.Sprintf("idempotency: MEASURED (not enforced) — %d resource(s) plan a change right after apply: %s", len(s.New), strings.Join(s.New, ", "))
}

// writeIdempotencySummary writes the summary as JSON.
func writeIdempotencySummary(path string, s IdempotencySummary) error {
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(raw, '\n'), 0o600)
}
