// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/zclconf/go-cty/cty"
)

// The AWS template's ElastiCache user group associations must apply ONE AT A TIME, after the
// replication group is available, each with room to wait out a slow propagation.
//
// AWS max-config e2e run 51718164777 failed at apply on
// module.elasticache[0].aws_elasticache_user_group_association.redis_associate_password_user_to_group:
// "timeout while waiting for state to become 'active' (last state: 'modifying', timeout: 10m0s)".
// Each association is a ModifyUserGroup; ElastiCache propagates it to every shard of the replication
// group and queues a modification that arrives while the group is still modifying, so parallel links,
// or a link that starts while the replication group is settling, wait out each other's propagation
// inside the provider's 10m default. The run before it applied the same config cleanly.
//
// A `tofu test` cannot see depends_on and the plan-shape snapshot records actions, not edges, so this
// reads the module's HCL. It judges EVERY association in every .tf file of the module, so a link
// added later, in whichever file, is held to the same chain without anyone remembering this test
// exists.

const (
	redisModuleDir        = "infra/templates/project/aws/modules/redis"
	redisModuleCallPath   = "infra/templates/project/aws/elasticache.tf"
	userGroupAssocType    = "aws_elasticache_user_group_association"
	minUserGroupAssocWait = 30 * time.Minute
)

// associationLinkDeps are what every link must wait for: the replication group (created available by
// the cloudposse module) and the settle sleep after it.
var associationLinkDeps = []string{"module.redis", "time_sleep.wait_30_seconds"}

// assocLink is one aws_elasticache_user_group_association resource block as the chain sees it.
type assocLink struct {
	name      string
	deps      map[string]bool
	repeated  string // "for_each" or "count" when the block expands into concurrent instances
	expandVar string // the var.<name> the expansion reads, when it is exactly one
	timeouts  map[string]hcl.Expression
}

// traversalString renders a depends_on element or a for_each expression as `a.b.c`.
func traversalString(e hclsyntax.Expression) (string, bool) {
	x, ok := e.(*hclsyntax.ScopeTraversalExpr)
	if !ok {
		return "", false
	}
	var parts []string
	for _, step := range x.Traversal {
		switch s := step.(type) {
		case hcl.TraverseRoot:
			parts = append(parts, s.Name)
		case hcl.TraverseAttr:
			parts = append(parts, s.Name)
		default:
			return "", false
		}
	}
	return strings.Join(parts, "."), true
}

// parseAssocLinks reads every user group association block in one file's src.
func parseAssocLinks(src []byte, filename string) ([]assocLink, error) {
	f, diags := hclsyntax.ParseConfig(src, filename, hcl.InitialPos)
	if diags.HasErrors() {
		return nil, diags
	}
	body, ok := f.Body.(*hclsyntax.Body)
	if !ok {
		return nil, fmt.Errorf("%s: not native HCL syntax", filename)
	}
	var links []assocLink
	for _, b := range body.Blocks {
		if b.Type != "resource" || len(b.Labels) != 2 || b.Labels[0] != userGroupAssocType {
			continue
		}
		l := assocLink{name: b.Labels[0] + "." + b.Labels[1], deps: map[string]bool{}, timeouts: map[string]hcl.Expression{}}
		if a, ok := b.Body.Attributes["depends_on"]; ok {
			tup, ok := a.Expr.(*hclsyntax.TupleConsExpr)
			if !ok {
				return nil, fmt.Errorf("%s: depends_on is not a list", l.name)
			}
			for _, e := range tup.Exprs {
				s, ok := traversalString(e)
				if !ok {
					return nil, fmt.Errorf("%s: depends_on holds something other than a reference", l.name)
				}
				l.deps[s] = true
			}
		}
		for _, meta := range []string{"for_each", "count"} {
			if a, ok := b.Body.Attributes[meta]; ok {
				l.repeated = meta
				if s, ok := traversalString(a.Expr); ok && strings.HasPrefix(s, "var.") && strings.Count(s, ".") == 1 {
					l.expandVar = strings.TrimPrefix(s, "var.")
				}
			}
		}
		for _, inner := range b.Body.Blocks {
			if inner.Type == "timeouts" {
				for k, a := range inner.Body.Attributes {
					l.timeouts[k] = a.Expr
				}
			}
		}
		links = append(links, l)
	}
	return links, nil
}

// checkAssocChain returns every way the links fail to form one serial chain behind the replication
// group with long enough timeouts. rootSets reports whether the root's module call passes a variable.
func checkAssocChain(links []assocLink, rootSets func(string) bool) []string {
	var problems []string
	if len(links) == 0 {
		return []string{"no " + userGroupAssocType + " found: the check would pass vacuously"}
	}
	byName := map[string]*assocLink{}
	for i := range links {
		byName[links[i].name] = &links[i]
	}

	for _, l := range links {
		for _, d := range associationLinkDeps {
			if !l.deps[d] {
				problems = append(problems, fmt.Sprintf("%s: depends_on lacks %s, so it can start while the replication group is still settling", l.name, d))
			}
		}
		for _, op := range []string{"create", "delete"} {
			e, ok := l.timeouts[op]
			if !ok {
				problems = append(problems, fmt.Sprintf("%s: no timeouts.%s, so the provider's 10m default applies", l.name, op))
				continue
			}
			v, diags := e.Value(nil)
			if diags.HasErrors() || !v.IsKnown() || v.IsNull() || !v.Type().Equals(cty.String) {
				problems = append(problems, fmt.Sprintf("%s: timeouts.%s is not a literal duration", l.name, op))
				continue
			}
			d, err := time.ParseDuration(v.AsString())
			if err != nil {
				problems = append(problems, fmt.Sprintf("%s: timeouts.%s = %q is not a duration: %v", l.name, op, v.AsString(), err))
				continue
			}
			if d < minUserGroupAssocWait {
				problems = append(problems, fmt.Sprintf("%s: timeouts.%s = %s, want at least %s", l.name, op, d, minUserGroupAssocWait))
			}
		}
		if l.repeated != "" {
			switch {
			case l.expandVar == "":
				problems = append(problems, fmt.Sprintf("%s: %s is not a single var.<name>, so how many concurrent instances it expands to cannot be checked", l.name, l.repeated))
			case rootSets(l.expandVar):
				problems = append(problems, fmt.Sprintf("%s: the root now passes %s, so its %s instances modify the user group CONCURRENTLY; serialise them before wiring it", l.name, l.expandVar, l.repeated))
			}
		}
	}

	// The chain: exactly one head (no association it waits for), then each link is waited for by
	// exactly one successor, and walking successors visits every association once.
	preds := map[string][]string{}
	succs := map[string][]string{}
	for _, l := range links {
		for d := range l.deps {
			if _, ok := byName[d]; ok {
				preds[l.name] = append(preds[l.name], d)
				succs[d] = append(succs[d], l.name)
			}
		}
	}
	var heads []string
	for _, l := range links {
		if len(preds[l.name]) == 0 {
			heads = append(heads, l.name)
		}
	}
	sort.Strings(heads)
	if len(heads) != 1 {
		return append(problems, fmt.Sprintf("want exactly one association that waits for no other, got %d %v: they would modify the user group in parallel", len(heads), heads))
	}
	seen := map[string]bool{}
	for cur := heads[0]; ; {
		seen[cur] = true
		if byName[cur].repeated != "" && len(succs[cur]) > 0 {
			problems = append(problems, fmt.Sprintf("%s: a %s link must be the LAST in the chain; its instances run concurrently, so a successor waits on all of them at once", cur, byName[cur].repeated))
		}
		next := succs[cur]
		if len(next) == 0 {
			break
		}
		sort.Strings(next)
		if len(next) > 1 {
			problems = append(problems, fmt.Sprintf("%s: %v all wait for it and for nothing between them, so they run in parallel", cur, next))
			break
		}
		if seen[next[0]] {
			problems = append(problems, fmt.Sprintf("%s: depends_on cycle", next[0]))
			break
		}
		cur = next[0]
	}
	for _, l := range links {
		if !seen[l.name] {
			problems = append(problems, fmt.Sprintf("%s: not reachable on the chain from %s", l.name, heads[0]))
		}
	}
	return problems
}

// rootModuleArgs returns the argument names the root's `module "elasticache"` call sets.
func rootModuleArgs(t *testing.T, path string) map[string]bool {
	t.Helper()
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	f, diags := hclsyntax.ParseConfig(src, path, hcl.InitialPos)
	if diags.HasErrors() {
		t.Fatal(diags)
	}
	for _, b := range f.Body.(*hclsyntax.Body).Blocks {
		if b.Type == "module" && len(b.Labels) == 1 && b.Labels[0] == "elasticache" {
			args := map[string]bool{}
			for k := range b.Body.Attributes {
				args[k] = true
			}
			return args
		}
	}
	t.Fatalf("%s: no module \"elasticache\" block", path)
	return nil
}

// TestAWSRedisUserGroupAssociationsApplyOneAtATime holds the real module to the chain.
func TestAWSRedisUserGroupAssociationsApplyOneAtATime(t *testing.T) {
	root := templateRepoRoot(t)
	files, err := filepath.Glob(filepath.Join(root, redisModuleDir, "*.tf"))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) == 0 {
		t.Fatalf("no .tf files under %s: the module moved, re-anchor this test", redisModuleDir)
	}
	var links []assocLink
	for _, path := range files {
		src, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		found, err := parseAssocLinks(src, path)
		if err != nil {
			t.Fatal(err)
		}
		links = append(links, found...)
	}
	args := rootModuleArgs(t, filepath.Join(root, redisModuleCallPath))
	for _, p := range checkAssocChain(links, func(v string) bool { return args[v] }) {
		t.Error(p)
	}
	if len(links) < 2 {
		t.Errorf("found %d associations in %s, expected the password user and the tenants: the parse no longer sees the module", len(links), redisModuleDir)
	}
}

// TestAWSRedisUserGroupChainCheckRefusesTheShapesThatFailed proves the check above can fail: the
// configuration run 51718164777 applied, and each single defect it must catch.
func TestAWSRedisUserGroupChainCheckRefusesTheShapesThatFailed(t *testing.T) {
	const timeouts = "\n  timeouts {\n    create = \"30m\"\n    delete = \"30m\"\n  }\n"
	good := `
resource "aws_elasticache_user_group_association" "a" {` + timeouts + `
  depends_on = [module.redis, time_sleep.wait_30_seconds]
}
resource "aws_elasticache_user_group_association" "b" {
  for_each = var.redis_tenants` + timeouts + `
  depends_on = [module.redis, time_sleep.wait_30_seconds, aws_elasticache_user_group_association.a]
}
`
	never := func(string) bool { return false }
	for _, tc := range []struct {
		name     string
		src      string
		rootSets func(string) bool
		want     string // a substring of some problem; "" means no problem at all
	}{
		{name: "the fixed shape passes", src: good, rootSets: never},
		{
			name: "the shape run 51718164777 applied",
			src: `
resource "aws_elasticache_user_group_association" "a" {
  depends_on = [module.redis, aws_elasticache_user_group.redis_tenants]
}
resource "aws_elasticache_user_group_association" "b" {
  for_each   = var.redis_tenants
  depends_on = [module.redis, time_sleep.wait_30_seconds]
}
`,
			rootSets: never, want: "exactly one association",
		},
		{name: "a short create timeout", src: strings.Replace(good, `create = "30m"`, `create = "10m"`, 1), rootSets: never, want: "timeouts.create = 10m0s"},
		{name: "no delete timeout", src: strings.Replace(good, `delete = "30m"`, ``, 1), rootSets: never, want: "no timeouts.delete"},
		{name: "a link before the replication group", src: strings.Replace(good, "[module.redis, time_sleep.wait_30_seconds]", "[time_sleep.wait_30_seconds]", 1), rootSets: never, want: "lacks module.redis"},
		{name: "the root wires the tenants", src: good, rootSets: func(v string) bool { return v == "redis_tenants" }, want: "CONCURRENTLY"},
		{
			name: "a for_each link in the middle",
			src: good + `
resource "aws_elasticache_user_group_association" "c" {` + timeouts + `
  depends_on = [module.redis, time_sleep.wait_30_seconds, aws_elasticache_user_group_association.b]
}
`,
			rootSets: never, want: "must be the LAST",
		},
		{
			name: "two links behind the same one",
			src: good + `
resource "aws_elasticache_user_group_association" "c" {` + timeouts + `
  depends_on = [module.redis, time_sleep.wait_30_seconds, aws_elasticache_user_group_association.a]
}
`,
			rootSets: never, want: "run in parallel",
		},
		{name: "no association at all", src: `resource "aws_elasticache_user" "u" {}`, rootSets: never, want: "vacuously"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			links, err := parseAssocLinks([]byte(tc.src), "fixture.tf")
			if err != nil {
				t.Fatal(err)
			}
			problems := checkAssocChain(links, tc.rootSets)
			if tc.want == "" {
				if len(problems) > 0 {
					t.Fatalf("want no problems, got %q", problems)
				}
				return
			}
			for _, p := range problems {
				if strings.Contains(p, tc.want) {
					return
				}
			}
			t.Fatalf("want a problem containing %q, got %q", tc.want, problems)
		})
	}
}
