// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// The shapes measured on the AWS max-config e2e run 51684063980 (hashicorp/aws 6.75.0): the three
// resources the refresh-only idempotency check read "modified" right after a clean apply.
const (
	ecMod     = "module.elasticache[0]"
	ecGroup   = "module.elasticache[0].aws_elasticache_user_group.redis_tenants"
	ecAssocPw = "module.elasticache[0].aws_elasticache_user_group_association.redis_associate_password_user_to_group"
	ecAssocT  = `module.elasticache[0].aws_elasticache_user_group_association.redis_associate_users_to_tenants_group["app"]`
	ecGroupID = "ug-e2e-redis"

	rdsMod      = "module.rds_maindb[0].module.aurora_serverless_v2"
	rdsCluster  = "module.rds_maindb[0].module.aurora_serverless_v2.aws_rds_cluster.primary[0]"
	rdsInst1    = "module.rds_maindb[0].module.aurora_serverless_v2.aws_rds_cluster_instance.default[0]"
	rdsInst2    = "module.rds_maindb[0].module.aurora_serverless_v2.aws_rds_cluster_instance.default[1]"
	rdsID       = "rds-e2e-maindb"
	rdsInst1ID  = "rds-e2e-maindb-1"
	rdsInst2ID  = "rds-e2e-maindb-2"
	s3Mod       = `module.s3_bucket[0].module.s3_bucket["assets"]`
	s3Bucket    = `module.s3_bucket[0].module.s3_bucket["assets"].aws_s3_bucket.default[0]`
	s3Version   = `module.s3_bucket[0].module.s3_bucket["assets"].aws_s3_bucket_versioning.default[0]`
	s3CORS      = `module.s3_bucket[0].module.s3_bucket["assets"].aws_s3_bucket_cors_configuration.default[0]`
	s3BucketNam = "e2e-assets-bucket"
)

// managed is a managed aws state resource.
func managed(addr, typ string, values map[string]any) *tfjson.StateResource {
	return &tfjson.StateResource{Address: addr, Mode: tfjson.ManagedResourceMode, Type: typ, ProviderName: awsProv, AttributeValues: values}
}

// awsUpdate is one refresh-only update in module mod.
func awsUpdate(addr, mod, typ string, b, a map[string]any) *tfjson.ResourceChange {
	return &tfjson.ResourceChange{
		Address: addr, ModuleAddress: mod, Mode: tfjson.ManagedResourceMode, Type: typ, ProviderName: awsProv,
		Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionUpdate}, Before: b, After: a},
	}
}

func userGroup(tags any, users ...any) map[string]any {
	return map[string]any{"id": ecGroupID, "user_group_id": ecGroupID, "engine": "redis", "user_ids": users, "tags": tags}
}

func rdsClusterValues(members []any, amvu any) map[string]any {
	return map[string]any{"id": rdsID, "cluster_identifier": rdsID, "engine": "aurora-postgresql", "cluster_members": members, "auto_minor_version_upgrade": amvu}
}

func rdsInstance(id string, amvu any) map[string]any {
	return map[string]any{"id": id, "identifier": id, "cluster_identifier": rdsID, "auto_minor_version_upgrade": amvu}
}

func corsInline() map[string]any {
	return map[string]any{
		"allowed_headers": []any{"*"},
		"allowed_methods": []any{"PUT", "GET"},
		"allowed_origins": []any{"https://app.example.com"},
		"expose_headers":  []any{"ETag"},
		"max_age_seconds": 3000.0,
	}
}

func corsConfigured() map[string]any {
	return map[string]any{
		"allowed_headers": []any{"*"},
		"allowed_methods": []any{"GET", "PUT"},
		"allowed_origins": []any{"https://app.example.com"},
		"expose_headers":  []any{"ETag"},
		"id":              "",
		"max_age_seconds": 3000.0,
	}
}

func bucketValues(versioningEnabled bool, cors []any) map[string]any {
	return map[string]any{
		"id": s3BucketNam, "bucket": s3BucketNam, "force_destroy": false,
		"versioning": []any{map[string]any{"enabled": versioningEnabled, "mfa_delete": false}},
		"cors_rule":  cors,
	}
}

// maxConfigPlan is run 51684063980's refresh-only plan, reduced to the three drifted resources and
// the member resources each one reads back.
func maxConfigPlan() *tfjson.Plan {
	return &tfjson.Plan{
		PriorState: &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{
			ChildModules: []*tfjson.StateModule{
				{Address: ecMod, Resources: []*tfjson.StateResource{
					managed(ecGroup, "aws_elasticache_user_group", userGroup(map[string]any{}, "redis-default", "redis-app", "app")),
					managed(ecAssocPw, "aws_elasticache_user_group_association", map[string]any{"id": ecGroupID + ",redis-app", "user_group_id": ecGroupID, "user_id": "redis-app"}),
					managed(ecAssocT, "aws_elasticache_user_group_association", map[string]any{"id": ecGroupID + ",app", "user_group_id": ecGroupID, "user_id": "app"}),
				}},
				{Address: rdsMod, Resources: []*tfjson.StateResource{
					managed(rdsCluster, "aws_rds_cluster", rdsClusterValues([]any{rdsInst1ID, rdsInst2ID}, false)),
					managed(rdsInst1, "aws_rds_cluster_instance", rdsInstance(rdsInst1ID, false)),
					managed(rdsInst2, "aws_rds_cluster_instance", rdsInstance(rdsInst2ID, false)),
				}},
				{Address: s3Mod, Resources: []*tfjson.StateResource{
					managed(s3Bucket, "aws_s3_bucket", bucketValues(true, []any{corsInline()})),
					managed(s3Version, "aws_s3_bucket_versioning", map[string]any{
						"id": s3BucketNam, "bucket": s3BucketNam,
						"versioning_configuration": []any{map[string]any{"status": "Enabled", "mfa_delete": ""}},
					}),
					managed(s3CORS, "aws_s3_bucket_cors_configuration", map[string]any{
						"id": s3BucketNam, "bucket": s3BucketNam, "cors_rule": []any{corsConfigured()},
					}),
				}},
			},
		}}},
		ResourceDrift: []*tfjson.ResourceChange{
			awsUpdate(ecGroup, ecMod, "aws_elasticache_user_group",
				userGroup(nil, "redis-default"),
				userGroup(map[string]any{}, "redis-default", "redis-app", "app")),
			awsUpdate(rdsCluster, rdsMod, "aws_rds_cluster",
				rdsClusterValues([]any{}, true),
				rdsClusterValues([]any{rdsInst1ID, rdsInst2ID}, false)),
			awsUpdate(s3Bucket, s3Mod, "aws_s3_bucket",
				bucketValues(false, []any{}),
				bucketValues(true, []any{corsInline()})),
		},
	}
}

// TestAWSMaxConfigMembersAreNotDrift is run 51684063980 stated as the fixed verdict: every delta on
// the three resources is a member a separate resource in the same module gave the container.
func TestAWSMaxConfigMembersAreNotDrift(t *testing.T) {
	p := Analyze(maxConfigPlan())
	if p.Drifted != 0 || p.Normalized != 3 {
		t.Fatalf("want 0 drifted / 3 normalized, got %d / %d: %+v", p.Drifted, p.Normalized, p.Details)
	}
	want := map[string]struct {
		reason NormalizedReason
		attrs  string
	}{
		// tags null -> {} is an empty collection; the resource carries the weaker of its two reasons.
		ecGroup:    {ReasonAssignmentBackReference, "tags,user_ids"},
		rdsCluster: {ReasonAssignmentBackReference, "auto_minor_version_upgrade,cluster_members"},
		s3Bucket:   {ReasonAssignmentBackReference, "cors_rule,versioning[0].enabled"},
	}
	for _, n := range p.NormalizedDetails {
		w, ok := want[n.Address]
		if !ok {
			t.Errorf("unexpected dismissal %s", n.Address)
			continue
		}
		if n.Reason != w.reason || strings.Join(n.Attributes, ",") != w.attrs {
			t.Errorf("%s: got %s %v, want %s %s", n.Address, n.Reason, n.Attributes, w.reason, w.attrs)
		}
	}
}

// assertOnlyDrift analyzes maxConfigPlan with f applied and asserts exactly addr drifted.
func assertOnlyDrift(t *testing.T, addr string, f func(p *tfjson.Plan)) {
	t.Helper()
	plan := maxConfigPlan()
	f(plan)
	p := Analyze(plan)
	if p.Drifted != 1 || p.Details[0].Address != addr {
		t.Fatalf("want only %s drifted, got %d: %+v", addr, p.Drifted, p.Details)
	}
}

// stateResource finds addr in plan's prior_state.
func stateResource(t *testing.T, plan *tfjson.Plan, addr string) *tfjson.StateResource {
	t.Helper()
	return statePrior(t, plan, addr)
}

// driftAt returns the resource_drift entry for addr.
func driftAt(plan *tfjson.Plan, addr string) *tfjson.ResourceChange {
	for _, rc := range plan.ResourceDrift {
		if rc.Address == addr {
			return rc
		}
	}
	return nil
}

// TestAWSMaxConfigMemberNarrowings: every out-of-band shape each rule must still report.
func TestAWSMaxConfigMemberNarrowings(t *testing.T) {
	cases := map[string]struct {
		addr string
		f    func(t *testing.T, p *tfjson.Plan)
	}{
		"user group: a user no association adds": {ecGroup, func(t *testing.T, p *tfjson.Plan) {
			a := userGroup(map[string]any{}, "redis-default", "redis-app", "app", "intruder")
			driftAt(p, ecGroup).Change.After = a
			stateResource(t, p, ecGroup).AttributeValues = a
		}},
		"user group: the recorded default user was removed": {ecGroup, func(t *testing.T, p *tfjson.Plan) {
			a := userGroup(map[string]any{}, "redis-app", "app")
			driftAt(p, ecGroup).Change.After = a
			stateResource(t, p, ecGroup).AttributeValues = a
		}},
		"user group: the association is for another group": {ecGroup, func(t *testing.T, p *tfjson.Plan) {
			stateResource(t, p, ecAssocT).AttributeValues["user_group_id"] = "ug-other"
		}},
		"user group: a tag added out of band": {ecGroup, func(t *testing.T, p *tfjson.Plan) {
			driftAt(p, ecGroup).Change.After.(map[string]any)["tags"] = map[string]any{"owner": "someone"}
		}},
		"rds: a member that is no managed instance of this cluster": {rdsCluster, func(t *testing.T, p *tfjson.Plan) {
			stateResource(t, p, rdsInst2).AttributeValues["cluster_identifier"] = "rds-other"
		}},
		"rds: auto_minor_version_upgrade no instance states": {rdsCluster, func(t *testing.T, p *tfjson.Plan) {
			stateResource(t, p, rdsInst1).AttributeValues["auto_minor_version_upgrade"] = true
			stateResource(t, p, rdsInst2).AttributeValues["auto_minor_version_upgrade"] = true
		}},
		"rds: instances that disagree": {rdsCluster, func(t *testing.T, p *tfjson.Plan) {
			stateResource(t, p, rdsInst2).AttributeValues["auto_minor_version_upgrade"] = true
		}},
		"rds: auto_minor_version_upgrade on a non-Aurora engine": {rdsCluster, func(t *testing.T, p *tfjson.Plan) {
			rc := driftAt(p, rdsCluster)
			rc.Change.Before.(map[string]any)["engine"] = "postgres"
			rc.Change.After.(map[string]any)["engine"] = "postgres"
		}},
		"s3: versioning enabled while the versioning resource says Suspended": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			stateResource(t, p, s3Version).AttributeValues["versioning_configuration"] = []any{map[string]any{"status": "Suspended", "mfa_delete": ""}}
		}},
		"s3: mfa_delete turned on out of band": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			driftAt(p, s3Bucket).Change.After.(map[string]any)["versioning"] = []any{map[string]any{"enabled": true, "mfa_delete": true}}
		}},
		"s3: the versioning resource is for another bucket": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			stateResource(t, p, s3Version).AttributeValues["bucket"] = "other-bucket"
		}},
		"s3: a CORS origin no configuration states": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			r := corsInline()
			r["allowed_origins"] = []any{"*"}
			driftAt(p, s3Bucket).Change.After.(map[string]any)["cors_rule"] = []any{r}
		}},
		"s3: a second CORS rule": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			r := corsInline()
			r["allowed_methods"] = []any{"DELETE"}
			driftAt(p, s3Bucket).Change.After.(map[string]any)["cors_rule"] = []any{corsInline(), r}
		}},
		"s3: the bucket already held CORS rules": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			r := corsInline()
			r["max_age_seconds"] = 60.0
			driftAt(p, s3Bucket).Change.Before.(map[string]any)["cors_rule"] = []any{r}
		}},
		"s3: a changed max age": {s3Bucket, func(t *testing.T, p *tfjson.Plan) {
			r := corsInline()
			r["max_age_seconds"] = 60.0
			driftAt(p, s3Bucket).Change.After.(map[string]any)["cors_rule"] = []any{r}
		}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			assertOnlyDrift(t, c.addr, func(p *tfjson.Plan) { c.f(t, p) })
		})
	}
}

// TestAWSMembersNeedTheSameModuleAndBothViews: a member resource in another module instance, or
// missing from the recorded view (its own value drifted unreadably), vouches for nothing.
func TestAWSMembersNeedTheSameModuleAndBothViews(t *testing.T) {
	gb := userGroup(nil, "redis-default")
	ga := userGroup(nil, "redis-default", "app")
	assoc := awsObj("aws_elasticache_user_group_association", ecMod, map[string]any{"user_group_id": ecGroupID, "user_id": "app"})

	if got := awsElastiCacheUserGroupUsers(gb, ga, siblingScope{st: sameViews(map[string]stateObject{ecAssocT: assoc}), provider: awsProv, module: ecMod}); strings.Join(got, ",") != "user_ids" {
		t.Fatalf("control: the associated user was not dismissed: %v", got)
	}
	if got := awsElastiCacheUserGroupUsers(gb, ga, siblingScope{st: sameViews(map[string]stateObject{ecAssocT: assoc}), provider: awsProv, module: "module.other"}); got != nil {
		t.Errorf("an association in another module vouched for the group: %v", got)
	}
	onlyLive := &stateIndex{refreshed: map[string]stateObject{ecAssocT: assoc}, recorded: map[string]stateObject{}}
	if got := awsElastiCacheUserGroupUsers(gb, ga, siblingScope{st: onlyLive, provider: awsProv, module: ecMod}); got != nil {
		t.Errorf("an association missing from the recorded view vouched for the group: %v", got)
	}
	if got := awsElastiCacheUserGroupUsers(gb, userGroup(nil, "redis-default", "app"), siblingScope{st: sameViews(nil), provider: awsProv, module: ecMod}); got != nil {
		t.Errorf("no association in state, yet dismissed: %v", got)
	}
	renamed := userGroup(nil, "redis-default", "app")
	renamed["user_group_id"] = "ug-renamed"
	if got := awsElastiCacheUserGroupUsers(gb, renamed, siblingScope{st: sameViews(map[string]stateObject{ecAssocT: assoc}), provider: awsProv, module: ecMod}); got != nil {
		t.Errorf("a changed user_group_id: %v", got)
	}

	cb := rdsClusterValues([]any{}, true)
	ca := rdsClusterValues([]any{rdsInst1ID}, false)
	inst := awsObj("aws_rds_cluster_instance", rdsMod, rdsInstance(rdsInst1ID, false))
	sib := siblingScope{st: sameViews(map[string]stateObject{rdsInst1: inst}), provider: awsProv, module: rdsMod}
	if got := awsRDSClusterInstances(cb, ca, sib); strings.Join(got, ",") != "cluster_members,auto_minor_version_upgrade" {
		t.Fatalf("control: the instance's membership and setting were not dismissed: %v", got)
	}
	if got := awsRDSClusterInstances(cb, ca, siblingScope{st: sib.st, provider: awsProv, module: "module.other"}); got != nil {
		t.Errorf("an instance in another module vouched for the cluster: %v", got)
	}
	// The instance left: only the recorded view holds it.
	gone := &stateIndex{refreshed: map[string]stateObject{}, recorded: map[string]stateObject{rdsInst1: inst}}
	if got := awsRDSClusterInstances(cb, ca, siblingScope{st: gone, provider: awsProv, module: rdsMod}); got != nil {
		t.Errorf("an instance gone from the refreshed view vouched for the cluster: %v", got)
	}
	// The instance's own setting moved between the views: it states nothing firm.
	moved := &stateIndex{
		refreshed: map[string]stateObject{rdsInst1: inst},
		recorded:  map[string]stateObject{rdsInst1: awsObj("aws_rds_cluster_instance", rdsMod, rdsInstance(rdsInst1ID, true))},
	}
	if got := awsRDSClusterInstances(rdsClusterValues([]any{rdsInst1ID}, true), ca, siblingScope{st: moved, provider: awsProv, module: rdsMod}); got != nil {
		t.Errorf("an instance whose setting moved vouched for the cluster: %v", got)
	}
	// No instance at all: a setting nothing states.
	if got := awsRDSClusterInstances(rdsClusterValues(nil, true), rdsClusterValues(nil, false), siblingScope{st: sameViews(nil), provider: awsProv, module: rdsMod}); got != nil {
		t.Errorf("a cluster with no instances: %v", got)
	}
	// A recorded null is the unset value; a non-boolean is not a setting.
	if got := awsRDSClusterInstances(rdsClusterValues([]any{rdsInst1ID}, nil), ca, sib); strings.Join(got, ",") != "auto_minor_version_upgrade" {
		t.Errorf("a recorded null setting: %v", got)
	}
	if got := awsRDSClusterInstances(rdsClusterValues([]any{rdsInst1ID}, "true"), ca, sib); got != nil {
		t.Errorf("a non-boolean recorded setting: %v", got)
	}
	if got := awsRDSClusterInstances(rdsClusterValues([]any{rdsInst1ID}, true), rdsClusterValues([]any{rdsInst1ID}, nil), sib); got != nil {
		t.Errorf("a non-boolean refreshed setting: %v", got)
	}
	// An unchanged setting is not this rule's to dismiss; the members still are.
	if got := awsRDSClusterInstances(rdsClusterValues([]any{}, false), ca, sib); strings.Join(got, ",") != "cluster_members" {
		t.Errorf("an unchanged setting: %v", got)
	}
	renamedCluster := rdsClusterValues([]any{rdsInst1ID}, false)
	renamedCluster["cluster_identifier"] = "rds-renamed"
	if got := awsRDSClusterInstances(cb, renamedCluster, sib); got != nil {
		t.Errorf("a changed cluster_identifier: %v", got)
	}
	// The instance is new to state: only the refreshed view holds it.
	fresh := &stateIndex{refreshed: map[string]stateObject{rdsInst1: inst}, recorded: map[string]stateObject{}}
	if got := awsRDSClusterInstances(cb, ca, siblingScope{st: fresh, provider: awsProv, module: rdsMod}); got != nil {
		t.Errorf("an instance missing from the recorded view vouched for the cluster: %v", got)
	}
	// The instance was recorded in ANOTHER cluster and has joined this one.
	otherRec := rdsInstance(rdsInst1ID, false)
	otherRec["cluster_identifier"] = "rds-other"
	joined := &stateIndex{
		refreshed: map[string]stateObject{rdsInst1: inst},
		recorded:  map[string]stateObject{rdsInst1: awsObj("aws_rds_cluster_instance", rdsMod, otherRec)},
	}
	if got := awsRDSClusterInstances(cb, ca, siblingScope{st: joined, provider: awsProv, module: rdsMod}); got != nil {
		t.Errorf("an instance recorded in another cluster vouched for this one: %v", got)
	}
}

// TestS3ValueShapes pins the readers' refusals.
func TestS3ValueShapes(t *testing.T) {
	for name, v := range map[string]any{
		"two blocks":      []any{map[string]any{}, map[string]any{}},
		"not a list":      "x",
		"a foreign field": []any{map[string]any{"enabled": true, "status": "Enabled"}},
		"a string flag":   []any{map[string]any{"enabled": "true"}},
		"not an object":   []any{"x"},
	} {
		if _, ok := s3VersioningKey(v); ok {
			t.Errorf("s3VersioningKey accepted %s", name)
		}
	}
	for name, v := range map[string]any{
		"null":         nil,
		"empty":        []any{},
		"an off block": []any{map[string]any{"enabled": false, "mfa_delete": nil}},
	} {
		if k, ok := s3VersioningKey(v); !ok || k != s3VersioningOff {
			t.Errorf("s3VersioningKey(%s) = %q %v, want off", name, k, ok)
		}
	}

	r := corsInline()
	r["id"] = "label"
	if _, ok := corsRuleKey(r, false); ok {
		t.Error("an inline rule with an id field was accepted")
	}
	if _, ok := corsRuleKey(r, true); !ok {
		t.Error("a configuration rule's label refused the rule")
	}
	bad := corsInline()
	bad["max_age_seconds"] = 1.5
	if _, ok := corsRuleKey(bad, false); ok {
		t.Error("a fractional max age was accepted")
	}
	unset := corsInline()
	unset["max_age_seconds"] = nil
	unset["expose_headers"] = nil
	zero := corsInline()
	zero["max_age_seconds"] = 0.0
	zero["expose_headers"] = []any{}
	a, okA := corsRuleKey(unset, false)
	b, okB := corsRuleKey(zero, false)
	if !okA || !okB || a != b {
		t.Errorf("null and empty/zero should be one rule: %q vs %q", a, b)
	}
	if _, ok := corsRuleKey("x", false); ok {
		t.Error("a non-object rule was accepted")
	}
	// A recorded non-list CORS value, or a now-empty one, is not this shape.
	sib := siblingScope{st: sameViews(nil), provider: awsProv, module: s3Mod}
	if awsS3CORS("x", []any{corsInline()}, s3BucketNam, sib) || awsS3CORS(nil, []any{}, s3BucketNam, sib) {
		t.Error("awsS3CORS accepted a malformed delta")
	}

	// A member resource whose own value is malformed vouches for nothing.
	on := []any{map[string]any{"enabled": true, "mfa_delete": false}}
	for name, cfg := range map[string]any{
		"control":       []any{map[string]any{"status": "Enabled"}},
		"not a list":    "Enabled",
		"two blocks":    []any{map[string]any{"status": "Enabled"}, map[string]any{"status": "Enabled"}},
		"not an object": []any{"Enabled"},
	} {
		st := sameViews(map[string]stateObject{s3Version: awsObj("aws_s3_bucket_versioning", s3Mod, map[string]any{"bucket": s3BucketNam, "versioning_configuration": cfg})})
		got := awsS3Versioning(nil, on, s3BucketNam, siblingScope{st: st, provider: awsProv, module: s3Mod})
		if got != (name == "control") {
			t.Errorf("versioning_configuration %s: dismissed=%v", name, got)
		}
	}
	if awsS3Versioning(on, on, s3BucketNam, sib) || awsS3Versioning(nil, nil, s3BucketNam, sib) || awsS3Versioning(nil, "x", s3BucketNam, sib) {
		t.Error("awsS3Versioning accepted a recorded-versioned, unversioned or malformed delta")
	}
	for name, rules := range map[string]any{
		"control":    []any{corsConfigured()},
		"not a list": corsConfigured(),
		"a bad rule": []any{"x"},
	} {
		st := sameViews(map[string]stateObject{s3CORS: awsObj("aws_s3_bucket_cors_configuration", s3Mod, map[string]any{"bucket": s3BucketNam, "cors_rule": rules})})
		got := awsS3CORS([]any{}, []any{corsInline()}, s3BucketNam, siblingScope{st: st, provider: awsProv, module: s3Mod})
		if got != (name == "control") {
			t.Errorf("cors configuration %s: dismissed=%v", name, got)
		}
	}
	otherBucket := sameViews(map[string]stateObject{s3CORS: awsObj("aws_s3_bucket_cors_configuration", s3Mod, map[string]any{"bucket": "other-bucket", "cors_rule": []any{corsConfigured()}})})
	if awsS3CORS([]any{}, []any{corsInline()}, s3BucketNam, siblingScope{st: otherBucket, provider: awsProv, module: s3Mod}) {
		t.Error("a CORS configuration for another bucket vouched for this one")
	}
	if awsS3CORS([]any{}, []any{"x"}, s3BucketNam, sib) {
		t.Error("an unreadable inline CORS rule was accepted")
	}
	nonString := corsInline()
	nonString["allowed_methods"] = []any{5.0}
	if _, ok := corsRuleKey(nonString, false); ok {
		t.Error("a non-string method was accepted")
	}
	if awsS3BucketSubresources(map[string]any{"bucket": "a"}, map[string]any{"bucket": "b"}, sib) != nil {
		t.Error("a renamed bucket was read")
	}
}

// TestAWSMemberRulesAreAWSOnly: the same shape under another provider address is not read.
func TestAWSMemberRulesAreAWSOnly(t *testing.T) {
	plan := maxConfigPlan()
	for _, rc := range plan.ResourceDrift {
		rc.ProviderName = "registry.opentofu.org/example/aws-fork"
	}
	if p := Analyze(plan); p.Drifted != 3 {
		t.Fatalf("a foreign provider's resources were dismissed: drifted=%d", p.Drifted)
	}
}
