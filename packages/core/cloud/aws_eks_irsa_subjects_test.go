// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/zclconf/go-cty/cty"
)

// The ServiceAccounts each IRSA role in the AWS template's EKS module trusts.
//
// The trust document is rendered inside the upstream iam-role-for-service-accounts-eks module by an
// `aws_iam_policy_document` data source, which a mocked `tofu test` plan cannot show. So the trusted
// subjects are read from the module's HCL: every .tf file under modules/eks is parsed, and each
// `module` block is paired with the subject lists written inside it. Which file a role lives in, the
// order of the blocks and the comments around them do not matter.

const (
	eksModuleDir    = "infra/templates/project/aws/modules/eks"
	irsaModuleSrc   = "terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks"
	irsaSubjectsArg = "namespace_service_accounts"
)

// wantEKSIRSASubjects is every IRSA role the module declares, by module label, and the exact
// namespace:serviceaccount pairs it trusts (sorted).
var wantEKSIRSASubjects = map[string][]string{
	"vpc_cni_irsa": {"kube-system:aws-node"},
	"irsa-ebs-csi": {"kube-system:ebs-csi-controller-sa"},
	"iam_assumable_role_admin_secrets_operator":             {"external-secrets-operator:external-secrets-operator-sa"},
	"iam_assumable_role_external_dns":                       {"cert-manager:cert-manager", "external-dns:addon-external-dns", "external-dns:external-dns-sa"},
	"iam_assumable_role_admin_aws_load_balancer_controller": {"kube-system:aws-load-balancer-controller-sa"},
}

// eksIRSAFacts is what the parse of the module's files yields.
type eksIRSAFacts struct {
	subjects map[string][]string // module label → trusted subjects, sorted
	problems []string
}

// collectSubjectLists walks expr and returns every value written for `namespace_service_accounts`
// inside an object constructor. A list that is not literal strings is reported, not skipped.
func collectSubjectLists(label string, expr hclsyntax.Expression) ([]string, []string) {
	var subjects, problems []string
	_ = hclsyntax.VisitAll(expr, func(n hclsyntax.Node) hcl.Diagnostics {
		obj, ok := n.(*hclsyntax.ObjectConsExpr)
		if !ok {
			return nil
		}
		for _, item := range obj.Items {
			if hcl.ExprAsKeyword(item.KeyExpr) != irsaSubjectsArg {
				continue
			}
			s, err := literalStringList(item.ValueExpr)
			if err != nil {
				problems = append(problems, fmt.Sprintf("module %q: %s %v", label, irsaSubjectsArg, err))
				continue
			}
			subjects = append(subjects, s...)
		}
		return nil
	})
	return subjects, problems
}

// literalStringList evaluates expr with no variables and requires a list of known strings.
func literalStringList(expr hclsyntax.Expression) ([]string, error) {
	if _, ok := expr.(*hclsyntax.TupleConsExpr); !ok {
		return nil, fmt.Errorf("is not a literal list")
	}
	v, diags := expr.Value(nil)
	if diags.HasErrors() || !v.IsWhollyKnown() {
		return nil, fmt.Errorf("is not a list of literal strings")
	}
	var out []string
	for it := v.ElementIterator(); it.Next(); {
		_, e := it.Element()
		if e.IsNull() || !e.Type().Equals(cty.String) {
			return nil, fmt.Errorf("holds a non-string element")
		}
		out = append(out, e.AsString())
	}
	return out, nil
}

// hasAttributeAnywhere reports whether name is set as an argument or an object key anywhere in body.
func hasAttributeAnywhere(body *hclsyntax.Body, name string) bool {
	found := false
	_ = hclsyntax.VisitAll(body, func(n hclsyntax.Node) hcl.Diagnostics {
		switch x := n.(type) {
		case *hclsyntax.Attribute:
			if x.Name == name {
				found = true
			}
		case *hclsyntax.ObjectConsExpr:
			for _, item := range x.Items {
				if hcl.ExprAsKeyword(item.KeyExpr) == name {
					found = true
				}
			}
		}
		return nil
	})
	return found
}

// parseEKSIRSA reads the IRSA facts out of a set of parsed module files.
func parseEKSIRSA(files map[string]*hclsyntax.Body) eksIRSAFacts {
	facts := eksIRSAFacts{subjects: map[string][]string{}}
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, name := range names {
		for _, b := range files[name].Blocks {
			if b.Type == "resource" && len(b.Labels) == 2 && b.Labels[0] == "aws_iam_role" {
				facts.problems = append(facts.problems, fmt.Sprintf("%s: resource \"aws_iam_role\" %q builds a role whose trust this test does not read; use the IRSA module", name, b.Labels[1]))
			}
			if b.Type != "module" || len(b.Labels) != 1 {
				continue
			}
			label := b.Labels[0]
			isIRSA := false
			if a, ok := b.Body.Attributes["source"]; ok {
				if v, d := a.Expr.Value(nil); !d.HasErrors() && v.Type().Equals(cty.String) && v.AsString() == irsaModuleSrc {
					isIRSA = true
				}
			}
			var subjects []string
			for _, a := range b.Body.Attributes {
				if a.Name == irsaSubjectsArg {
					s, err := literalStringList(a.Expr)
					if err != nil {
						facts.problems = append(facts.problems, fmt.Sprintf("%s: module %q: %s %v", name, label, irsaSubjectsArg, err))
						continue
					}
					subjects = append(subjects, s...)
					continue
				}
				s, p := collectSubjectLists(label, a.Expr)
				subjects = append(subjects, s...)
				for _, msg := range p {
					facts.problems = append(facts.problems, name+": "+msg)
				}
			}
			if isIRSA && hasAttributeAnywhere(b.Body, "assume_role_condition_test") {
				facts.problems = append(facts.problems, fmt.Sprintf("%s: module %q sets assume_role_condition_test; unset, the upstream module matches subjects with StringEquals, and StringLike would turn a subject into a pattern", name, label))
			}
			if len(subjects) == 0 {
				if isIRSA {
					facts.problems = append(facts.problems, fmt.Sprintf("%s: IRSA module %q has no literal %s list, so the subjects it trusts are not read here", name, label, irsaSubjectsArg))
				}
				continue
			}
			if _, dup := facts.subjects[label]; dup {
				facts.problems = append(facts.problems, fmt.Sprintf("%s: module %q declared twice", name, label))
			}
			sort.Strings(subjects)
			facts.subjects[label] = subjects
		}
	}
	return facts
}

// parseHCLDir parses every .tf file directly under dir.
func parseHCLDir(t *testing.T, dir string) map[string]*hclsyntax.Body {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(dir, "*.tf"))
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatalf("no .tf files under %s: the module moved, re-anchor this test", dir)
	}
	out := map[string]*hclsyntax.Body{}
	for _, p := range paths {
		src, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		f, diags := hclsyntax.ParseConfig(src, p, hcl.InitialPos)
		if diags.HasErrors() {
			t.Fatal(diags)
		}
		out[filepath.Base(p)] = f.Body.(*hclsyntax.Body)
	}
	return out
}

// TestAWSEKSModuleIRSARolesTrustExactServiceAccounts pins, per IRSA module call in modules/eks, the
// exact ServiceAccounts it trusts.
func TestAWSEKSModuleIRSARolesTrustExactServiceAccounts(t *testing.T) {
	facts := parseEKSIRSA(parseHCLDir(t, filepath.Join(templateRepoRoot(t), eksModuleDir)))
	for _, p := range facts.problems {
		t.Error(p)
	}
	if !reflect.DeepEqual(facts.subjects, wantEKSIRSASubjects) {
		t.Errorf("modules/eks must trust exactly these namespace:serviceaccount pairs, per role.\n got: %v\nwant: %v", facts.subjects, wantEKSIRSASubjects)
	}
}

// TestAWSEKSModuleIRSAParseRefusesTheShapesItGuards proves the check above can fail.
func TestAWSEKSModuleIRSAParseRefusesTheShapesItGuards(t *testing.T) {
	const role = `
module "r" {
  source = "` + irsaModuleSrc + `"
  oidc_providers = {
    main = {
      provider_arn               = "x"
      namespace_service_accounts = ["ns:sa"]
    }
  }
}
`
	for _, tc := range []struct {
		name string
		src  string
		want string // substring of a problem; "" means the subjects must parse cleanly
	}{
		{name: "a literal list parses", src: role},
		{name: "a list through a local", src: strings.Replace(role, `["ns:sa"]`, `local.sas`, 1), want: "is not a literal list"},
		{name: "a StringLike role", src: strings.Replace(role, "oidc_providers", "assume_role_condition_test = \"StringLike\"\n  oidc_providers", 1), want: "assume_role_condition_test"},
		{name: "a hand-written role", src: role + `resource "aws_iam_role" "x" {}`, want: "aws_iam_role"},
		{name: "an IRSA module with no list", src: strings.Replace(role, `namespace_service_accounts = ["ns:sa"]`, ``, 1), want: "no literal"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, diags := hclsyntax.ParseConfig([]byte(tc.src), "fixture.tf", hcl.InitialPos)
			if diags.HasErrors() {
				t.Fatal(diags)
			}
			facts := parseEKSIRSA(map[string]*hclsyntax.Body{"fixture.tf": f.Body.(*hclsyntax.Body)})
			if tc.want == "" {
				if len(facts.problems) > 0 || !reflect.DeepEqual(facts.subjects, map[string][]string{"r": {"ns:sa"}}) {
					t.Fatalf("want r → [ns:sa] and no problems, got %v %q", facts.subjects, facts.problems)
				}
				return
			}
			for _, p := range facts.problems {
				if strings.Contains(p, tc.want) {
					return
				}
			}
			t.Fatalf("want a problem containing %q, got %q", tc.want, facts.problems)
		})
	}
}
