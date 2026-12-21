// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"regexp"
	"strconv"
	"strings"
)

// A role's trust policy that is unknown until apply is, on a fresh cluster, the COMMON case rather
// than an edge: an IRSA role trusts the cluster's OIDC provider, which the same apply creates, so
// every IRSA role's assume_role_policy is computed. OIDC-001 used to report all of them as
// not_evaluable, and a fresh AWS cluster-only plan therefore carried `verdict=not_evaluable` on every
// deploy (#9661) — the gate could never say anything about the trust it exists to check.
//
// The policy is not unknowable, though. It is built from an aws_iam_policy_document data source, and
// a data source whose inputs are unknown is DEFERRED: the plan carries a `read` change for it whose
// planned body has every value that does not depend on the unknown input. For an IRSA trust that is
// the effect, the actions, the principal TYPE, each condition's test and VALUES — everything except
// the provider ARN and the condition KEYS that are derived from it.
//
// deferredTrust judges that body. It is deliberately narrow:
//
//   - The role's assume_role_policy must be set from exactly ONE policy document's json and nothing
//     else (no jsonencode, no merge, no second reference) — otherwise the document is not the policy.
//   - Every unknown in the document must be a principal identifier or a condition key. An unknown
//     effect, action, test or value means the body is not known well enough to judge.
//   - No source/override documents (they splice in statements the body does not show).
//
// When the condition KEYS are known it applies the same subjectIsBound check as a known policy. When
// they are not, a key's name cannot be read — and the subject binding is exactly the question of
// WHICH key carries WHICH value. That is answered only for a document emitted by a pinned module
// whose source fixes the shape (irsaTrustModules): there, the condition whose values are
// `system:serviceaccount:<namespace>:<name>` IS the `:sub` condition, by that module's code. Anywhere
// else an unknown key stays not_evaluable, because a statement could name the service accounts under
// `:aud` and leave `:sub` unconstrained.

// irsaTrustModules are the module sources and EXACT versions whose trust-document shape deferredTrust
// relies on. terraform-aws-modules/iam//modules/iam-role-for-service-accounts-eks v5.34.0 emits, per
// OIDC provider, one statement: Allow sts:AssumeRoleWithWebIdentity to a Federated principal, with a
// condition `<issuer>:sub` over `system:serviceaccount:<ns>:<sa>` for each namespace_service_accounts
// entry, and a condition `<issuer>:aud` over `sts.amazonaws.com`, both with assume_role_condition_test
// as the test (modules/iam-role-for-service-accounts-eks/main.tf, data.aws_iam_policy_document.this).
// A version is added here only after its main.tf has been read for that shape; a range constraint is
// never trusted, because it can resolve to a version nobody read.
var irsaTrustModules = map[string]map[string]bool{
	"terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks": {"5.34.0": true},
}

// serviceAccountSubject is the form of a Kubernetes service account's OIDC subject.
const serviceAccountSubject = "system:serviceaccount:"

// policyDocRefRe matches a configuration reference to an aws_iam_policy_document, with an optional
// literal instance key and an optional json attribute — the forms tfjson lists for
// `data.aws_iam_policy_document.this[0].json`.
var policyDocRefRe = regexp.MustCompile(`^(data\.aws_iam_policy_document\.[A-Za-z0-9_-]+)(\[[^\]]+\])?(\.(json|minified_json))?$`)

// deferredTrust judges a role whose assume_role_policy is unknown by the policy document it is built
// from. judged is false when it cannot (see the file comment); then federated and findings mean
// nothing. Otherwise federated reports whether any statement is an OIDC web-identity trust, and
// findings are the OIDC-001 failures, one sentence each.
func deferredTrust(r *plannedResource) (federated bool, findings []string, judged bool) {
	doc := r.trustDocument()
	if doc == nil {
		return false, nil, false
	}
	for _, key := range []string{"source_policy_documents", "override_policy_documents", "source_json", "override_json"} {
		if attrUnknown(doc.afterUnknown, key) || !emptyValue(doc.after[key]) {
			return false, nil, false
		}
	}
	stmtUnknown, _ := asObject(doc.afterUnknown)
	for _, p := range unknownPaths(stmtUnknown["statement"], "") {
		if !allowedDeferredUnknown.MatchString(p) {
			return false, nil, false
		}
	}
	raw, ok := doc.after["statement"].([]any)
	if !ok {
		return false, nil, false
	}
	trusted := irsaTrustModules[doc.moduleSource][doc.moduleVersion]
	for _, rs := range raw {
		st, ok := asObject(rs)
		if !ok {
			return false, nil, false
		}
		if !emptyValue(st["not_actions"]) || !emptyValue(st["not_principals"]) {
			return false, nil, false
		}
		if !isFederatedDocStatement(st) {
			continue
		}
		federated = true
		conds := docConditions(st)
		keysKnown := true
		for _, c := range conds {
			if c.variable == "" {
				keysKnown = false
			}
		}
		switch {
		case keysKnown:
			stmt := iamStatement{Condition: map[string]any{}}
			for _, c := range conds {
				byKey, _ := stmt.Condition[c.test].(map[string]any)
				if byKey == nil {
					byKey = map[string]any{}
					stmt.Condition[c.test] = byKey
				}
				prev := toStringSlice(byKey[c.variable])
				byKey[c.variable] = toAnySlice(append(prev, c.values...))
			}
			if safe, why := subjectIsBound(stmt); !safe {
				findings = append(findings, why)
			}
		case trusted:
			if why := moduleSubjectFinding(conds); why != "" {
				findings = append(findings, why)
			}
		default:
			// The keys are unknown and nothing fixes which condition is the subject.
			return false, nil, false
		}
	}
	return federated, findings, true
}

// trustDocument is the deferred aws_iam_policy_document read this role's assume_role_policy is set
// from, or nil when the attribute is not set from exactly one such document, or the read is not in
// the plan.
func (r *plannedResource) trustDocument() *plannedResource {
	if r.reads == nil || r.configExprs == nil {
		return nil
	}
	e := r.configExprs["assume_role_policy"]
	if e == nil || e.ExpressionData == nil || len(e.References) == 0 {
		return nil
	}
	// The module INSTANCE this role lives in ("module.irsa_karpenter[0]."), which the data source's
	// absolute address shares: configuration references are module-local and instance-free.
	at := strings.LastIndex(r.address, r.rtype+".")
	if at < 0 {
		return nil
	}
	instance := r.address[:at]
	base, keyed := "", ""
	for _, ref := range e.References {
		m := policyDocRefRe.FindStringSubmatch(ref)
		if m == nil {
			return nil // a reference to anything else: the document is not the whole policy
		}
		if base != "" && m[1] != base {
			return nil // two documents
		}
		base = m[1]
		if m[2] != "" {
			keyed = m[1] + m[2]
		}
	}
	addr := instance + base
	if keyed != "" {
		addr = instance + keyed
	}
	d := r.reads[addr]
	if d == nil || d.rtype != "aws_iam_policy_document" {
		return nil
	}
	return d
}

// allowedDeferredUnknown is the set of unknown paths in a deferred policy document's statements that
// deferredTrust tolerates: the principal identifiers (the OIDC provider ARN) and the condition keys
// (derived from that ARN). Anything else unknown makes the document unjudgeable.
var allowedDeferredUnknown = regexp.MustCompile(`^\[\d+\]\.(principals\[\d+\]\.identifiers(\[\d+\])?|condition\[\d+\]\.variable)$`)

// unknownPaths lists the paths, below prefix, at which an after_unknown structure marks a value
// unknown, in the `[i].key[j]` form allowedDeferredUnknown reads.
func unknownPaths(v any, prefix string) []string {
	switch t := v.(type) {
	case bool:
		if t {
			return []string{prefix}
		}
	case []any:
		var out []string
		for i, e := range t {
			out = append(out, unknownPaths(e, prefix+"["+strconv.Itoa(i)+"]")...)
		}
		return out
	case map[string]any:
		var out []string
		for k, e := range t {
			out = append(out, unknownPaths(e, prefix+"."+k)...)
		}
		return out
	}
	return nil
}

// emptyValue reports whether a planned attribute is absent: null, an empty string or an empty list.
func emptyValue(v any) bool {
	switch t := v.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(t) == ""
	case []any:
		return len(t) == 0
	default:
		return false
	}
}

// isFederatedDocStatement is isFederatedWebIdentity for a policy-document statement block: Allow
// (the document's default when effect is unset), a Federated principal, and an action that covers
// sts:AssumeRoleWithWebIdentity.
func isFederatedDocStatement(st map[string]any) bool {
	if e := asString(st["effect"]); e != "" && !strings.EqualFold(e, "Allow") {
		return false
	}
	fed := false
	if ps, ok := st["principals"].([]any); ok {
		for _, p := range ps {
			if po, ok := asObject(p); ok && asString(po["type"]) == "Federated" {
				fed = true
			}
		}
	}
	if !fed {
		return false
	}
	for _, a := range toStringSlice(st["actions"]) {
		if actionCovers(a, "sts:AssumeRoleWithWebIdentity") {
			return true
		}
	}
	return false
}

// docCondition is one condition block of a policy-document statement. variable is "" when unknown.
type docCondition struct {
	test, variable string
	values         []string
}

// docConditions reads a statement's condition blocks.
func docConditions(st map[string]any) []docCondition {
	raw, _ := st["condition"].([]any)
	out := make([]docCondition, 0, len(raw))
	for _, rc := range raw {
		c, ok := asObject(rc)
		if !ok {
			continue
		}
		out = append(out, docCondition{
			test:     asString(c["test"]),
			variable: asString(c["variable"]),
			values:   toStringSlice(c["values"]),
		})
	}
	return out
}

// moduleSubjectFinding judges the subject binding of a statement from a module in irsaTrustModules,
// whose condition keys are unknown: the condition over service-account subjects is the `:sub`
// condition. Returns the OIDC-001 finding, or "" when the subject is bound.
func moduleSubjectFinding(conds []docCondition) string {
	found := false
	for _, c := range conds {
		if len(c.values) == 0 {
			continue
		}
		allSA := true
		for _, v := range c.values {
			if !strings.HasPrefix(v, serviceAccountSubject) {
				allSA = false
			}
		}
		if !allSA {
			continue
		}
		found = true
		if strings.Contains(strings.ToLower(c.test), "like") {
			for _, v := range c.values {
				if strings.ContainsAny(v, "*?") {
					return "federated trust binds `sub` with a wildcard (" + c.test + " " + v + ") — any service account it matches can assume this role; pin the exact subject with StringEquals"
				}
			}
		}
	}
	if !found {
		return "federated trust has no `:sub` condition naming a service account — any identity from the OIDC provider can assume this role"
	}
	return ""
}

// toAnySlice widens a []string for an iamStatement.Condition value, which toStringSlice reads back.
func toAnySlice(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
}
