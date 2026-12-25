// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
)

// The member half of the aws ASSIGNMENT BACK-REFERENCE tier: a container whose Read reports the
// members SEPARATE resources gave it after it was created.
//
// Measured on the AWS max-config e2e run 51684063980 (2026-12-25, hashicorp/aws 6.75.0): the deploy
// converged and the normal re-plan proposed nothing ("0 resource(s) would change"), but the
// refresh-only idempotency check read three resources "modified" minutes after the apply:
//
//	aws_elasticache_user_group.redis_tenants   user_ids              [default] -> [default, + each user
//	                                                                    an aws_elasticache_user_group_association added]
//	aws_rds_cluster.primary (cloudposse)        cluster_members       []        -> [the aws_rds_cluster_instance ids]
//	                                            auto_minor_version_upgrade        -> what its instances state
//	aws_s3_bucket.default (cloudposse)          versioning[0].enabled false     -> true (aws_s3_bucket_versioning "Enabled")
//	                                            cors_rule             []        -> the aws_s3_bucket_cors_configuration rules
//
// (The user group's `tags` null -> {} is an empty collection and is dismissed by that tier.)
//
// Every one is the aws_route_table / aws_route mechanism with another pair of types. The container
// is created first and recorded without its members; the member resource is created afterwards and
// nothing re-reads the container in that apply. The template cannot state these values on the
// container: the user group already ignores `user_ids` (ignore_changes governs a normal plan, never
// a refresh-only delta), an Aurora cluster's members are instances that need the cluster to exist,
// and the bucket's inline `versioning` / `cors_rule` are the deprecated arguments the provider
// documents as conflicting with aws_s3_bucket_versioning / aws_s3_bucket_cors_configuration.
//
// Each rule proves the refreshed value is EXACTLY what managed member resources of the same provider,
// in the same module instance, state for THIS container in both the recorded and the refreshed
// state (siblingScope.declared). A user added to the group, an instance joined to the cluster,
// versioning enabled or a CORS rule written out of band is stated by no member resource, so it stays
// drift; so does anything recorded that the container lost.

// awsElastiCacheUserGroupUsers verifies that a user group's user_ids only GAINED users, each the
// user_id of an aws_elasticache_user_group_association in scope whose user_group_id is this group's.
func awsElastiCacheUserGroupUsers(before, after map[string]any, sib siblingScope) []string {
	group, ok := sameNonEmpty(before, after, "user_group_id")
	if !ok {
		return nil
	}
	gained, ok := gainedStrings(before["user_ids"], after["user_ids"])
	if !ok {
		return nil
	}
	declared := sib.declared("aws_elasticache_user_group_association", func(v map[string]any) []string {
		g, _ := v["user_group_id"].(string)
		u, _ := v["user_id"].(string)
		if g != group || u == "" {
			return nil
		}
		return []string{u}
	})
	if !allIn(gained, declared) {
		return nil
	}
	return []string{"user_ids"}
}

// awsRDSClusterInstances verifies the two attributes an RDS cluster reads back from the
// aws_rds_cluster_instance resources joined to it:
//
//   - cluster_members only GAINED identifiers, each the identifier of a managed instance in scope
//     whose cluster_identifier is this cluster's (the provider fills cluster_members from
//     DescribeDBClusters' DBClusterMembers);
//   - on an Aurora engine only, auto_minor_version_upgrade changed to the one value EVERY managed
//     instance of this cluster states, identically in both views. The template never sets it on the
//     cluster (cloudposse/rds-cluster passes it to the instances only, and the API accepts it on
//     CreateDBCluster for Multi-AZ DB clusters only); Aurora reports the cluster's value from its
//     instances. An instance that disagrees, is missing from either view, or states no boolean
//     refuses — and a value no instance states is a real change.
func awsRDSClusterInstances(before, after map[string]any, sib siblingScope) []string {
	cluster, ok := sameNonEmpty(before, after, "cluster_identifier")
	if !ok {
		return nil
	}
	var roots []string
	if gained, ok := gainedStrings(before["cluster_members"], after["cluster_members"]); ok {
		declared := sib.declared("aws_rds_cluster_instance", func(v map[string]any) []string {
			c, _ := v["cluster_identifier"].(string)
			id, _ := v["identifier"].(string)
			if c != cluster || id == "" {
				return nil
			}
			return []string{id}
		})
		if allIn(gained, declared) {
			roots = append(roots, "cluster_members")
		}
	}
	if awsAuroraMinorUpgradeFromInstances(before, after, cluster, sib) {
		roots = append(roots, "auto_minor_version_upgrade")
	}
	return roots
}

// awsAuroraMinorUpgradeFromInstances is the auto_minor_version_upgrade half of
// awsRDSClusterInstances.
func awsAuroraMinorUpgradeFromInstances(before, after map[string]any, cluster string, sib siblingScope) bool {
	engine, ok := sameNonEmpty(before, after, "engine")
	if !ok || !strings.HasPrefix(engine, "aurora") {
		return false
	}
	now, ok := after["auto_minor_version_upgrade"].(bool)
	if !ok {
		return false
	}
	switch prior := before["auto_minor_version_upgrade"].(type) {
	case nil:
	case bool:
		if prior == now {
			return false
		}
	default:
		return false
	}
	members := 0
	for addr, live := range sib.st.refreshed {
		if !sib.holds(live, "aws_rds_cluster_instance") {
			continue
		}
		if c, _ := live.values["cluster_identifier"].(string); c != cluster {
			continue
		}
		rec, ok := sib.st.recorded[addr]
		if !ok || !sib.holds(rec, "aws_rds_cluster_instance") {
			return false
		}
		for _, v := range []map[string]any{rec.values, live.values} {
			if c, _ := v["cluster_identifier"].(string); c != cluster {
				return false
			}
			if b, ok := v["auto_minor_version_upgrade"].(bool); !ok || b != now {
				return false
			}
		}
		members++
	}
	// An instance only the recorded view holds left the cluster's state: refuse rather than guess.
	for addr, rec := range sib.st.recorded {
		if !sib.holds(rec, "aws_rds_cluster_instance") {
			continue
		}
		if c, _ := rec.values["cluster_identifier"].(string); c != cluster {
			continue
		}
		if live, ok := sib.st.refreshed[addr]; !ok || !sib.holds(live, "aws_rds_cluster_instance") {
			return false
		}
	}
	return members > 0
}

// awsS3BucketSubresources verifies the two deprecated inline bucket attributes the template's
// bucket module (cloudposse/s3-bucket) writes through separate resources:
//
//   - versioning: recorded as never versioned (null, [] or one {enabled=false, mfa_delete=false}
//     block) and now exactly the one block an aws_s3_bucket_versioning in scope for this bucket
//     states ("Enabled" status ⇒ enabled, "Enabled" mfa_delete ⇒ mfa_delete);
//   - cors_rule: recorded empty and now only rules an aws_s3_bucket_cors_configuration in scope for
//     this bucket states, compared field by field with list order ignored (the configuration's
//     fields are sets; the bucket's Read returns them as lists).
func awsS3BucketSubresources(before, after map[string]any, sib siblingScope) []string {
	bucket, ok := sameNonEmpty(before, after, "bucket")
	if !ok {
		return nil
	}
	var roots []string
	if awsS3Versioning(before["versioning"], after["versioning"], bucket, sib) {
		roots = append(roots, "versioning")
	}
	if awsS3CORS(before["cors_rule"], after["cors_rule"], bucket, sib) {
		roots = append(roots, "cors_rule")
	}
	return roots
}

// awsS3Versioning is the versioning half of awsS3BucketSubresources.
func awsS3Versioning(prior, now any, bucket string, sib siblingScope) bool {
	if p, ok := s3VersioningKey(prior); !ok || p != s3VersioningOff {
		return false
	}
	key, ok := s3VersioningKey(now)
	if !ok || key == s3VersioningOff {
		return false
	}
	declared := sib.declared("aws_s3_bucket_versioning", func(v map[string]any) []string {
		if b, _ := v["bucket"].(string); b != bucket {
			return nil
		}
		blocks, ok := v["versioning_configuration"].([]any)
		if !ok || len(blocks) != 1 {
			return nil
		}
		cfg, ok := blocks[0].(map[string]any)
		if !ok {
			return nil
		}
		status, _ := cfg["status"].(string)
		mfa, _ := stringOrNull(cfg["mfa_delete"])
		return []string{s3VersioningState(status == "Enabled", mfa == "Enabled")}
	})
	_, ok = declared[key]
	return ok
}

// s3VersioningOff is the key of a bucket that was never versioned.
var s3VersioningOff = s3VersioningState(false, false)

// s3VersioningState renders a versioning state as a key.
func s3VersioningState(enabled, mfaDelete bool) string {
	return "enabled=" + strconv.FormatBool(enabled) + ",mfa_delete=" + strconv.FormatBool(mfaDelete)
}

// s3VersioningKey reads the bucket's inline versioning attribute: null or [] is never versioned,
// one block holding only boolean enabled/mfa_delete is its state, anything else refuses.
func s3VersioningKey(v any) (string, bool) {
	if v == nil {
		return s3VersioningOff, true
	}
	list, ok := v.([]any)
	if !ok || len(list) > 1 {
		return "", false
	}
	if len(list) == 0 {
		return s3VersioningOff, true
	}
	block, ok := list[0].(map[string]any)
	if !ok {
		return "", false
	}
	var enabled, mfa bool
	for k, val := range block {
		b, isBool := val.(bool)
		if val != nil && !isBool {
			return "", false
		}
		switch k {
		case "enabled":
			enabled = b
		case "mfa_delete":
			mfa = b
		default:
			return "", false
		}
	}
	return s3VersioningState(enabled, mfa), true
}

// awsS3CORS is the cors_rule half of awsS3BucketSubresources.
func awsS3CORS(prior, now any, bucket string, sib siblingScope) bool {
	if p, ok := prior.([]any); prior != nil && (!ok || len(p) != 0) {
		return false
	}
	rules, ok := now.([]any)
	if !ok || len(rules) == 0 {
		return false
	}
	declared := sib.declared("aws_s3_bucket_cors_configuration", func(v map[string]any) []string {
		if b, _ := v["bucket"].(string); b != bucket {
			return nil
		}
		list, ok := v["cors_rule"].([]any)
		if !ok {
			return nil
		}
		keys := make([]string, 0, len(list))
		for _, e := range list {
			if k, ok := corsRuleKey(e, true); ok {
				keys = append(keys, k)
			}
		}
		return keys
	})
	for _, e := range rules {
		k, ok := corsRuleKey(e, false)
		if !ok {
			return false
		}
		if _, ok := declared[k]; !ok {
			return false
		}
	}
	return true
}

// corsRuleFields are the fields a CORS rule carries on both the bucket and the configuration.
var corsRuleFields = []string{"allowed_headers", "allowed_methods", "allowed_origins", "expose_headers"}

// corsRuleKey renders one CORS rule as a key: each list field sorted (null ≡ []), max_age_seconds
// as an integer (null ≡ 0, the provider's own reading of an unset value). An unknown field refuses,
// except the configuration's own rule `id`: a label the bucket's inline rule has no field for, which
// grants nothing.
func corsRuleKey(v any, configuration bool) (string, bool) {
	rule, ok := v.(map[string]any)
	if !ok {
		return "", false
	}
	known := map[string]bool{"max_age_seconds": true}
	for _, f := range corsRuleFields {
		known[f] = true
	}
	for k, val := range rule {
		if known[k] {
			continue
		}
		if _, isLabel := stringOrNull(val); configuration && k == "id" && isLabel {
			continue
		}
		return "", false
	}
	parts := make([][]string, 0, len(corsRuleFields)+1)
	for _, f := range corsRuleFields {
		list, ok := stringList(rule[f])
		if !ok {
			return "", false
		}
		sorted := append([]string{}, list...)
		sort.Strings(sorted)
		parts = append(parts, sorted)
	}
	age := "0"
	if raw := rule["max_age_seconds"]; raw != nil {
		s, ok := integral(raw)
		if !ok {
			return "", false
		}
		age = s
	}
	parts = append(parts, []string{age})
	b, err := json.Marshal(parts)
	if err != nil {
		return "", false
	}
	return string(b), true
}
