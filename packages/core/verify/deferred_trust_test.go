// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// testdata/aws_irsa_deferred_trust.json is a REAL `tofu show -json` of a fresh IRSA role: the
// pinned terraform-aws-modules/iam//modules/iam-role-for-service-accounts-eks v5.34.0, trusting an
// OIDC provider ARN that is unknown until apply (a terraform_data id stands in for
// module.eks.oidc_provider_arn), planned with tofu 1.13 and hashicorp/aws 6.75.0. Two edits, both
// so it could be planned without AWS credentials: the module's `data "aws_caller_identity"` was
// replaced by a literal account id (it feeds only the self-assume statement, which is off), so the
// module was planned from a local copy and the module call's source/version were written back to the
// registry values. Its configuration section is trimmed to the role and its policy document.
//
// The shape that matters is the one the beta-r2 deploy hit (#9678): the role's assume_role_policy
// is unknown, and the deferred data.aws_iam_policy_document read carries the statement with every
// condition KEY unknown and every condition VALUE known.

// irsaPlan loads the fixture as a generic map, applies mutate, and decodes it as a plan.
func irsaPlan(t *testing.T, mutate func(p map[string]any)) *tfjson.Plan {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "aws_irsa_deferred_trust.json"))
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	if mutate != nil {
		mutate(raw)
	}
	b, err = json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	var plan tfjson.Plan
	if err := json.Unmarshal(b, &plan); err != nil {
		t.Fatal(err)
	}
	return &plan
}

// oidcControl evaluates the plan and returns OIDC-001.
func oidcControl(t *testing.T, plan *tfjson.Plan) ControlResult {
	t.Helper()
	rep, err := Evaluate(context.Background(), plan)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range rep.Controls {
		if c.ID == "OIDC-001" {
			return c
		}
	}
	t.Fatalf("no OIDC-001 in the report: %+v", rep.Controls)
	return ControlResult{}
}

// policyDocChange returns the deferred policy-document read's change in the raw fixture.
func policyDocChange(t *testing.T, p map[string]any) map[string]any {
	t.Helper()
	for _, rc := range p["resource_changes"].([]any) {
		m := rc.(map[string]any)
		if strings.HasSuffix(m["address"].(string), "data.aws_iam_policy_document.this[0]") {
			return m["change"].(map[string]any)
		}
	}
	t.Fatal("the fixture has no deferred policy-document read")
	return nil
}

// firstStatement returns statement[0] of the read's after and after_unknown.
func firstStatement(t *testing.T, p map[string]any) (after, unknown map[string]any) {
	t.Helper()
	ch := policyDocChange(t, p)
	after = ch["after"].(map[string]any)["statement"].([]any)[0].(map[string]any)
	unknown = ch["after_unknown"].(map[string]any)["statement"].([]any)[0].(map[string]any)
	return after, unknown
}

// moduleCall returns the irsa module call in the raw fixture's configuration.
func moduleCall(p map[string]any) map[string]any {
	return p["configuration"].(map[string]any)["root_module"].(map[string]any)["module_calls"].(map[string]any)["irsa_karpenter"].(map[string]any)
}

// TestOIDC001JudgesADeferredIRSATrust is #9678 item 4: the IRSA role of a fresh cluster is judged —
// pass, with no coverage gap — instead of making every AWS cluster plan not_evaluable.
func TestOIDC001JudgesADeferredIRSATrust(t *testing.T) {
	c := oidcControl(t, irsaPlan(t, nil))
	if c.Status != StatusPass {
		t.Fatalf("OIDC-001 = %s (coverage %q, findings %+v), want pass", c.Status, c.Coverage, c.Findings)
	}
	if strings.Contains(c.Coverage, "not known until apply") {
		t.Errorf("the judged role is still listed as a coverage gap: %s", c.Coverage)
	}
}

// TestOIDC001DeferredTrustStillFailsAWildcardSubject: judging the deferred body must not make it a
// rubber stamp. A StringLike wildcard over the service-account subject is the headline OIDC-001
// failure whether or not the policy JSON is known.
func TestOIDC001DeferredTrustStillFailsAWildcardSubject(t *testing.T) {
	plan := irsaPlan(t, func(p map[string]any) {
		st, _ := firstStatement(t, p)
		for _, rc := range st["condition"].([]any) {
			c := rc.(map[string]any)
			c["test"] = "StringLike"
			if strings.HasPrefix(c["values"].([]any)[0].(string), serviceAccountSubject) {
				c["values"] = []any{"system:serviceaccount:karpenter:*"}
			}
		}
	})
	c := oidcControl(t, plan)
	if c.Status != StatusFail || len(c.Findings) != 1 || !strings.Contains(c.Findings[0].Message, "wildcard") {
		t.Fatalf("OIDC-001 = %s %+v, want a fail naming the wildcard subject", c.Status, c.Findings)
	}
}

// TestOIDC001DeferredTrustFailsWithNoSubjectCondition: a trust with only the audience condition lets
// any identity of the provider assume the role.
func TestOIDC001DeferredTrustFailsWithNoSubjectCondition(t *testing.T) {
	plan := irsaPlan(t, func(p map[string]any) {
		st, unk := firstStatement(t, p)
		var keep []any
		for _, rc := range st["condition"].([]any) {
			if !strings.HasPrefix(rc.(map[string]any)["values"].([]any)[0].(string), serviceAccountSubject) {
				keep = append(keep, rc)
			}
		}
		st["condition"] = keep
		unk["condition"] = []any{map[string]any{"values": []any{false}, "variable": true}}
	})
	c := oidcControl(t, plan)
	if c.Status != StatusFail || len(c.Findings) != 1 || !strings.Contains(c.Findings[0].Message, "no `:sub`") {
		t.Fatalf("OIDC-001 = %s %+v, want a fail for the missing subject", c.Status, c.Findings)
	}
}

// TestOIDC001DeferredTrustIsNotEvaluableOutsideAPinnedModule: with the condition keys unknown, the
// subject condition is identified only by the pinned module's fixed shape. A range constraint (which
// could resolve to a version nobody read) or a different source stays not_evaluable — a statement
// could name the service accounts under `:aud` and leave `:sub` open.
func TestOIDC001DeferredTrustIsNotEvaluableOutsideAPinnedModule(t *testing.T) {
	for name, mutate := range map[string]func(map[string]any){
		"a range constraint": func(p map[string]any) { moduleCall(p)["version_constraint"] = "~> 5.34" },
		"another source":     func(p map[string]any) { moduleCall(p)["source"] = "./modules/my-irsa" },
	} {
		t.Run(name, func(t *testing.T) {
			c := oidcControl(t, irsaPlan(t, mutate))
			if c.Status != StatusNotEvaluable || !strings.Contains(c.Coverage, "assume_role_policy not known until apply") {
				t.Fatalf("OIDC-001 = %s (coverage %q), want not_evaluable with the role named", c.Status, c.Coverage)
			}
		})
	}
}

// TestOIDC001DeferredTrustWithKnownKeysUsesTheOrdinaryCheck: when the condition keys ARE known, no
// module trust is needed — the ordinary subjectIsBound check runs on the deferred body, from any
// source.
func TestOIDC001DeferredTrustWithKnownKeysUsesTheOrdinaryCheck(t *testing.T) {
	plan := irsaPlan(t, func(p map[string]any) {
		moduleCall(p)["source"] = "./modules/my-irsa"
		st, unk := firstStatement(t, p)
		for _, rc := range st["condition"].([]any) {
			c := rc.(map[string]any)
			key := "oidc.eks.eu-west-1.amazonaws.com/id/ABC:aud"
			if strings.HasPrefix(c["values"].([]any)[0].(string), serviceAccountSubject) {
				key = "oidc.eks.eu-west-1.amazonaws.com/id/ABC:sub"
			}
			c["variable"] = key
		}
		for _, rc := range unk["condition"].([]any) {
			rc.(map[string]any)["variable"] = false
		}
	})
	if c := oidcControl(t, plan); c.Status != StatusPass {
		t.Fatalf("OIDC-001 = %s (coverage %q, findings %+v), want pass", c.Status, c.Coverage, c.Findings)
	}
}

// TestOIDC001DeferredTrustRefusesOtherUnknowns: only the provider ARN and the keys derived from it may
// be unknown. An unknown effect, or a policy built from more than the one document, is not judged.
func TestOIDC001DeferredTrustRefusesOtherUnknowns(t *testing.T) {
	for name, mutate := range map[string]func(map[string]any){
		"an unknown effect": func(p map[string]any) {
			st, unk := firstStatement(t, p)
			delete(st, "effect")
			unk["effect"] = true
		},
		"an override document": func(p map[string]any) {
			policyDocChange(t, p)["after"].(map[string]any)["override_policy_documents"] = []any{"{}"}
		},
		"a policy built from more than the document": func(p map[string]any) {
			m := moduleCall(p)["module"].(map[string]any)
			for _, r := range m["resources"].([]any) {
				rm := r.(map[string]any)
				if rm["address"] == "aws_iam_role.this" {
					e := rm["expressions"].(map[string]any)["assume_role_policy"].(map[string]any)
					e["references"] = append(e["references"].([]any), "local.extra_statements")
				}
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			if c := oidcControl(t, irsaPlan(t, mutate)); c.Status != StatusNotEvaluable {
				t.Fatalf("OIDC-001 = %s (findings %+v), want not_evaluable", c.Status, c.Findings)
			}
		})
	}
}

// fedStatement is a federated IRSA statement in policy-document form, keys unknown.
func fedStatement(conds ...any) map[string]any {
	cs := append([]any{}, conds...)
	return map[string]any{
		"actions":    []any{"sts:AssumeRoleWithWebIdentity"},
		"effect":     "Allow",
		"principals": []any{map[string]any{"type": "Federated", "identifiers": []any{nil}}},
		"condition":  cs,
	}
}

// docRole builds a role whose assume_role_policy is the json of the policy-document read doc, the
// way gatherPlanned would, with refs as its configuration references.
func docRole(refs []string, doc *plannedResource) plannedResource {
	reads := map[string]*plannedResource{}
	if doc != nil {
		reads[doc.address] = doc
	}
	return plannedResource{
		address: "module.m[0].aws_iam_role.this[0]",
		rtype:   "aws_iam_role",
		configExprs: map[string]*tfjson.Expression{
			"assume_role_policy": {ExpressionData: &tfjson.ExpressionData{References: refs}},
		},
		reads: reads,
	}
}

// pinnedDoc is a deferred policy-document read from the pinned IRSA module.
func pinnedDoc(after map[string]any) *plannedResource {
	return &plannedResource{
		address:       "module.m[0].data.aws_iam_policy_document.this[0]",
		rtype:         "aws_iam_policy_document",
		after:         after,
		afterUnknown:  map[string]any{"json": true},
		moduleSource:  "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks",
		moduleVersion: "5.34.0",
	}
}

var docRefs = []string{"data.aws_iam_policy_document.this[0].json", "data.aws_iam_policy_document.this[0]", "data.aws_iam_policy_document.this"}

// TestDeferredTrustBranches drives deferredTrust's refusals and judgements directly, one each.
func TestDeferredTrustBranches(t *testing.T) {
	sub := map[string]any{"test": "StringEquals", "values": []any{"system:serviceaccount:ns:sa"}}
	aud := map[string]any{"test": "StringEquals", "values": []any{"sts.amazonaws.com"}}
	empty := map[string]any{"test": "StringEquals", "values": []any{}}
	type want struct {
		federated, judged bool
		findings          int
	}
	cases := []struct {
		name string
		role plannedResource
		want want
	}{
		{"no reads at all", plannedResource{address: "aws_iam_role.r", rtype: "aws_iam_role"}, want{}},
		{"no references", docRole(nil, pinnedDoc(map[string]any{})), want{}},
		{"a reference to something else", docRole([]string{"local.policy"}, pinnedDoc(map[string]any{})), want{}},
		{"two documents", docRole([]string{"data.aws_iam_policy_document.a.json", "data.aws_iam_policy_document.b.json"}, pinnedDoc(map[string]any{})), want{}},
		{"the read is not in the plan", docRole(docRefs, nil), want{}},
		{"an address the role's type is not in", plannedResource{address: "weird", rtype: "aws_iam_role",
			configExprs: map[string]*tfjson.Expression{"assume_role_policy": {ExpressionData: &tfjson.ExpressionData{References: docRefs}}},
			reads:       map[string]*plannedResource{}}, want{}},
		{"an unkeyed document", func() plannedResource {
			d := pinnedDoc(map[string]any{"statement": []any{fedStatement(sub, aud)}})
			d.address = "module.m[0].data.aws_iam_policy_document.this"
			return docRole([]string{"data.aws_iam_policy_document.this.json", "data.aws_iam_policy_document.this"}, d)
		}(), want{federated: true, judged: true}},
		{"a source document", docRole(docRefs, pinnedDoc(map[string]any{"source_policy_documents": []any{"{}"}, "statement": []any{}})), want{}},
		{"an override document of an unexpected shape", docRole(docRefs, pinnedDoc(map[string]any{"override_json": map[string]any{}, "statement": []any{}})), want{}},
		{"an override document unknown until apply", docRole(docRefs, func() *plannedResource {
			d := pinnedDoc(map[string]any{"statement": []any{}})
			d.afterUnknown = map[string]any{"override_policy_documents": true}
			return d
		}()), want{}},
		{"the referenced read is not a policy document", docRole(docRefs, func() *plannedResource {
			d := pinnedDoc(map[string]any{"statement": []any{}})
			d.rtype = "aws_iam_role"
			return d
		}()), want{}},
		{"principals that are not a list", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{map[string]any{
			"actions": []any{"sts:AssumeRoleWithWebIdentity"}, "principals": "Federated",
		}}})), want{judged: true}},
		{"known keys with a wildcard subject fail", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{fedStatement(
			map[string]any{"test": "StringLike", "variable": "oidc.example/id/X:sub", "values": []any{"system:serviceaccount:ns:*"}},
			map[string]any{"test": "StringLike", "variable": "oidc.example/id/X:sub", "values": []any{"system:serviceaccount:other:sa"}})}})), want{federated: true, judged: true, findings: 1}},
		{"blank source json is no source", docRole(docRefs, pinnedDoc(map[string]any{"source_json": "  ", "statement": []any{fedStatement(sub, aud)}})), want{federated: true, judged: true}},
		{"statement is not a list", docRole(docRefs, pinnedDoc(map[string]any{"statement": "x"})), want{}},
		{"a statement that is not an object", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{"x"}})), want{}},
		{"not_actions", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{func() map[string]any {
			s := fedStatement(sub, aud)
			s["not_actions"] = []any{"s3:*"}
			return s
		}()}})), want{}},
		{"a service role is out of scope", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{map[string]any{
			"actions": []any{"sts:AssumeRole"}, "principals": []any{map[string]any{"type": "Service", "identifiers": []any{"ec2.amazonaws.com"}}},
		}}})), want{judged: true}},
		{"a Deny statement is not a trust", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{func() map[string]any {
			s := fedStatement(sub, aud)
			s["effect"] = "Deny"
			return s
		}()}})), want{judged: true}},
		{"a federated principal without the web-identity action", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{func() map[string]any {
			s := fedStatement(sub, aud)
			s["actions"] = []any{"sts:TagSession"}
			return s
		}()}})), want{judged: true}},
		{"bound subject", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{fedStatement(aud, sub)}})), want{federated: true, judged: true}},
		{"no subject among empty and audience conditions", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{fedStatement(empty, aud, "bad")}})), want{federated: true, judged: true, findings: 1}},
		{"a StringLike subject without a wildcard is bound", docRole(docRefs, pinnedDoc(map[string]any{"statement": []any{fedStatement(
			map[string]any{"test": "StringLike", "values": []any{"system:serviceaccount:ns:sa"}}, aud)}})), want{federated: true, judged: true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fed, findings, judged := deferredTrust(&tc.role)
			if judged != tc.want.judged || (judged && (fed != tc.want.federated || len(findings) != tc.want.findings)) {
				t.Fatalf("deferredTrust() = (federated %v, findings %v, judged %v), want %+v", fed, findings, judged, tc.want)
			}
		})
	}
}

// TestOIDC001DeferredServiceRoleAndBodylessReads: a deferred trust that turns out to be a SERVICE
// role is out of OIDC-001's scope (not a coverage gap), and a data read with no planned body is
// skipped rather than indexed.
func TestOIDC001DeferredServiceRoleAndBodylessReads(t *testing.T) {
	plan := irsaPlan(t, func(p map[string]any) {
		st, unk := firstStatement(t, p)
		st["actions"] = []any{"sts:AssumeRole"}
		st["principals"] = []any{map[string]any{"type": "Service", "identifiers": []any{"ec2.amazonaws.com"}}}
		st["condition"] = []any{}
		unk["principals"] = []any{map[string]any{"identifiers": []any{false}}}
		unk["condition"] = []any{}
		p["resource_changes"] = append(p["resource_changes"].([]any), map[string]any{
			"address": "data.aws_region.current", "mode": "data", "type": "aws_region", "name": "current",
			"provider_name": "registry.opentofu.org/hashicorp/aws",
			"change":        map[string]any{"actions": []any{"read"}, "before": nil, "after": nil},
		})
	})
	c := oidcControl(t, plan)
	if c.Status != StatusPass || strings.Contains(c.Coverage, "not known until apply") {
		t.Fatalf("OIDC-001 = %s (coverage %q), want pass with the service role out of scope", c.Status, c.Coverage)
	}
}
