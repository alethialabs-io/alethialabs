// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	tfjson "github.com/hashicorp/terraform-json"
)

// PhaseApplied marks a Report evaluated after the apply, against the state it wrote
// (EvaluateApplied). A report without a phase was evaluated on the plan, before anything changed.
const PhaseApplied = "applied"

// EvaluateApplied re-runs the control set over the resources a plan changed, reading each one's
// values from the state the apply wrote instead of from the plan.
//
// WHY. Some values a control must read do not exist until the apply creates them. The trust policy
// of an IRSA role names the cluster's OIDC provider, whose issuer id EKS assigns when it creates the
// cluster, so on a fresh cluster every IRSA role's assume_role_policy is `known after apply` — the
// key of its `:sub` condition included — and OIDC-001 had nothing to judge (prod 2026-12-21:
// verdict=not_evaluable, `module.irsa_fluentbit_cloudwatch[0].aws_iam_role.this[0]: assume_role_policy
// not known until apply`). No construction in the template can make the issuer id known earlier;
// what the plan cannot show, the state can. The pre-apply gate still decides whether the apply may
// run, on what the plan shows; this is the verdict on what the apply actually produced.
//
// SCOPE. Exactly the resources the plan created, updated or replaced (gatherPlanned), so the
// post-apply report answers the same question as the plan's, over the same set. A resource the
// state does not hold (the apply did not get to it) keeps its plan values, unknowns and all, and so
// stays not_evaluable rather than vanishing from the tally.
//
// The plan's configuration expressions are kept: controls that read references (HCLOUD-FW-001)
// read them from the configuration, which the apply does not change.
func EvaluateApplied(ctx context.Context, plan *tfjson.Plan, state *tfjson.State, opts Options) (*Report, error) {
	rep := &Report{CatalogVersion: CatalogVersion, Phase: PhaseApplied}
	if plan == nil {
		rep.Provider = "unknown"
		rep.Verdict = StatusNotEvaluable
		return rep, nil
	}
	values := stateValues(state)
	planned := gatherPlanned(plan)
	for i := range planned {
		if v, ok := values[planned[i].address]; ok {
			planned[i].after = v
			planned[i].afterUnknown = nil
		}
	}
	return evaluatePlanned(ctx, rep, planned, opts), nil
}

// stateValues indexes a state's managed resource instances by absolute address. A nil or empty
// state yields an empty index.
func stateValues(state *tfjson.State) map[string]map[string]any {
	out := map[string]map[string]any{}
	if state == nil || state.Values == nil {
		return out
	}
	var walk func(m *tfjson.StateModule)
	walk = func(m *tfjson.StateModule) {
		if m == nil {
			return
		}
		for _, r := range m.Resources {
			if r == nil || r.Mode != tfjson.ManagedResourceMode || r.AttributeValues == nil {
				continue
			}
			out[r.Address] = r.AttributeValues
		}
		for _, c := range m.ChildModules {
			walk(c)
		}
	}
	walk(state.Values.RootModule)
	return out
}

// StateSHA256 is the lowercase-hex SHA-256 of a state's JSON encoding, binding a post-apply report
// to the state it read. Empty for a nil state.
func StateSHA256(state *tfjson.State) string {
	if state == nil {
		return ""
	}
	b, err := json.Marshal(state)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// PostApplyEvidence is the post-apply verdict sealed into a receipt (Receipt.PostApply): the report
// EvaluateApplied produced, and the state it was evaluated against. The receipt's own Verdict and
// Report stay the PRE-apply ones — the decision that let the apply run — so a reader sees both what
// was known before the change and what the change produced.
//
// WHY Report IS A MAP. The canonical receipt form (canonical.go) orders an object of a receipt-1
// type (Report, ControlResult, …) by its frozen receipt-1 key order, and sorts every other object.
// A verifier OLDER than this field — and the console's twin, receipt-canonical.ts — does not know
// post_apply, so it canonicalizes the whole subtree as an unknown field: every key sorted, at every
// depth. Typed as *Report, this build would place the nested report's keys in receipt-1 order
// instead, and every older verifier would reject a receipt this one signed. A map encodes sorted at
// every depth, which is the form both of them compute. Read it back with (*PostApplyEvidence).Decoded.
type PostApplyEvidence struct {
	// StateSHA256 binds the report to the state it read (StateSHA256).
	StateSHA256 string `json:"state_sha256"`
	// Verdict is the report's verdict, repeated for a reader that does not open the report.
	Verdict Status `json:"verdict"`
	// Report is the post-apply report (Phase "applied") as a JSON object.
	Report map[string]any `json:"report"`
	// EvaluatedAt is an RFC3339 timestamp supplied by the caller.
	EvaluatedAt string `json:"evaluated_at,omitempty"`
}

// NewPostApplyEvidence seals a post-apply report and the state it read. A Report holds only
// strings, integers and slices of its own types, so its JSON round trip into a map cannot fail.
func NewPostApplyEvidence(rep *Report, state *tfjson.State, evaluatedAt string) *PostApplyEvidence {
	b, _ := json.Marshal(rep)
	var obj map[string]any
	_ = json.Unmarshal(b, &obj)
	return &PostApplyEvidence{StateSHA256: StateSHA256(state), Verdict: rep.Verdict, Report: obj, EvaluatedAt: evaluatedAt}
}

// Decoded returns the sealed post-apply report as a Report.
func (p *PostApplyEvidence) Decoded() (*Report, error) {
	b, err := json.Marshal(p.Report)
	if err != nil {
		return nil, err
	}
	var rep Report
	if err := json.Unmarshal(b, &rep); err != nil {
		return nil, err
	}
	return &rep, nil
}
