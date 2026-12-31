// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package protocol

import (
	"slices"
	"sort"
)

// Rule is one Kubernetes RBAC rule the agent's ServiceAccount holds: a Role rule in Namespace, or a
// ClusterRole rule when Namespace is "".
type Rule struct {
	Namespace string   `json:"namespace,omitempty"`
	APIGroups []string `json:"api_groups"`
	Resources []string `json:"resources"`
	Verbs     []string `json:"verbs"`
}

// UnitResources names the engine's own unit objects for RBAC: the one thing about the cluster only the
// adapter knows. It is data the adapter supplies; nothing here names an engine.
type UnitResources struct {
	APIGroup  string
	Resources []string
	// CommandVerbs are the Kubernetes verbs the engine needs to act on its units (for example patch, to
	// suspend auto-sync). Never "*", never create or delete.
	CommandVerbs []string
}

// kubeResources maps each agent resource to the Kubernetes API groups and resources it reads. No entry
// names secrets, RBAC objects or a wildcard; TestRBACNeverGrantsSecrets holds that.
var kubeResources = map[Resource]struct {
	groups    []string
	resources []string
}{
	ResourceWorkloads: {
		groups:    []string{"", "apps", "batch", "networking.k8s.io"},
		resources: []string{"configmaps", "services", "deployments", "statefulsets", "daemonsets", "replicasets", "jobs", "cronjobs", "ingresses"},
	},
	ResourcePods:    {groups: []string{""}, resources: []string{"pods"}},
	ResourcePodLogs: {groups: []string{""}, resources: []string{"pods/log"}},
	ResourceEvents:  {groups: []string{"", "events.k8s.io"}, resources: []string{"events"}},
	ResourceMetrics: {groups: []string{"metrics.k8s.io"}, resources: []string{"pods", "nodes"}},
	ResourceNodes:   {groups: []string{""}, resources: []string{"nodes"}},
	// ResourceVersion is served by the discovery endpoint every authenticated identity may read; it
	// needs no rule.
}

// kubeVerbs maps an agent verb to Kubernetes verbs for an object read.
func kubeVerbs(vs []Verb) []string {
	var out []string
	for _, v := range vs {
		switch v {
		case VerbRead:
			out = append(out, "get", "list")
		case VerbWatch:
			out = append(out, "watch")
		case VerbCommand:
			// commands act on delivery units only, through UnitResources.CommandVerbs
		}
	}
	return out
}

// RBACRules renders the Kubernetes rules a session's scopes need, so the agent's cluster identity and
// its handshake grant the same thing: one Role rule per scope per namespace, one ClusterRole rule per
// cluster-wide scope. The cluster agent's manifests must be rendered from this, not written by hand.
func RBACRules(scopes []Scope, units UnitResources) []Rule {
	var rules []Rule
	for _, s := range scopes {
		var groups, resources, verbs []string
		if s.Resource == ResourceDeliveryUnits {
			groups, resources = []string{units.APIGroup}, units.Resources
			verbs = kubeVerbs(s.Verbs)
			if slices.Contains(s.Verbs, VerbCommand) {
				for _, v := range units.CommandVerbs {
					if v != "*" && v != "create" && v != "delete" && v != "deletecollection" && v != "escalate" && v != "bind" && v != "impersonate" {
						verbs = append(verbs, v)
					}
				}
			}
		} else {
			k, ok := kubeResources[s.Resource]
			if !ok {
				continue
			}
			groups, resources, verbs = k.groups, k.resources, kubeVerbs(s.Verbs)
		}
		if len(resources) == 0 || len(verbs) == 0 {
			continue
		}
		verbs = uniq(verbs)
		if s.Resource.ClusterWide() {
			rules = append(rules, Rule{APIGroups: groups, Resources: resources, Verbs: verbs})
			continue
		}
		for _, ns := range s.Namespaces {
			rules = append(rules, Rule{Namespace: ns, APIGroups: groups, Resources: resources, Verbs: verbs})
		}
	}
	sort.SliceStable(rules, func(i, j int) bool { return rules[i].Namespace < rules[j].Namespace })
	return rules
}

// uniq returns vs sorted with duplicates removed.
func uniq(vs []string) []string {
	out := slices.Clone(vs)
	slices.Sort(out)
	return slices.Compact(out)
}
