// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package protocol

import (
	"fmt"
	"slices"
	"sort"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
)

// Resource is a class of cluster object the agent may touch. The set is closed: there is no member for
// Secrets, for RBAC objects, or for "everything".
type Resource string

// The resources an agent may be granted.
const (
	// ResourceDeliveryUnits is the engine's own unit objects, in the engine's namespace.
	ResourceDeliveryUnits Resource = "delivery_units"
	// ResourceWorkloads is Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, Services,
	// Ingresses and ConfigMaps in a managed namespace.
	ResourceWorkloads Resource = "workloads"
	ResourcePods      Resource = "pods"
	ResourcePodLogs   Resource = "pod_logs"
	ResourceEvents    Resource = "events"
	ResourceMetrics   Resource = "metrics"
	// ResourceNodes and ResourceVersion are the only cluster-wide resources: node and version facts.
	ResourceNodes   Resource = "nodes"
	ResourceVersion Resource = "version"
)

// Resources lists every resource.
var Resources = []Resource{
	ResourceDeliveryUnits, ResourceWorkloads, ResourcePods, ResourcePodLogs, ResourceEvents,
	ResourceMetrics, ResourceNodes, ResourceVersion,
}

// Valid reports whether r is a member of the resource vocabulary.
func (r Resource) Valid() bool { return slices.Contains(Resources, r) }

// ClusterWide reports whether the resource is granted without namespaces.
func (r Resource) ClusterWide() bool { return r == ResourceNodes || r == ResourceVersion }

// Verb is what the agent may do to a resource.
type Verb string

// The verbs. Command exists only on delivery units: the agent changes the cluster only by asking its
// engine to act, never by writing objects itself.
const (
	VerbRead    Verb = "read"
	VerbWatch   Verb = "watch"
	VerbCommand Verb = "command"
)

// Verbs lists every verb.
var Verbs = []Verb{VerbRead, VerbWatch, VerbCommand}

// Valid reports whether v is a member of the verb vocabulary.
func (v Verb) Valid() bool { return slices.Contains(Verbs, v) }

// Scope is one grant: some verbs on one resource in some namespaces (none for a cluster-wide resource).
type Scope struct {
	Resource   Resource `json:"resource"`
	Verbs      []Verb   `json:"verbs"`
	Namespaces []string `json:"namespaces,omitempty"`
}

// Policy is what the console allows an agent on one cluster: the namespaces Alethia manages there and
// the engine's own namespace.
type Policy struct {
	// ManagedNamespaces are the namespaces Alethia deploys services, add-ons and previews into.
	ManagedNamespaces []string
	// EngineNamespaces are where the engine keeps its unit objects.
	EngineNamespaces []string
}

// allows reports whether ns is a namespace the policy lets r be read in.
func (p Policy) allows(r Resource, ns string) bool {
	if r == ResourceDeliveryUnits {
		return slices.Contains(p.EngineNamespaces, ns)
	}
	return slices.Contains(p.ManagedNamespaces, ns)
}

// ValidateScopes checks requested scopes against the closed rules and the policy, and returns the first
// violation as a refusal. Nothing is trimmed: an agent that asks for more than it may have is
// misconfigured, and the session is refused rather than quietly narrowed.
func ValidateScopes(scopes []Scope, p Policy) *Refusal {
	if len(scopes) == 0 {
		return refuse(RefusedScope, "the agent asked for no scopes")
	}
	seen := map[Resource]bool{}
	for _, s := range scopes {
		if !s.Resource.Valid() {
			return refuse(RefusedScope, fmt.Sprintf("resource %q is not one an agent may be granted (Secrets and RBAC objects never are)", s.Resource))
		}
		if seen[s.Resource] {
			return refuse(RefusedScope, fmt.Sprintf("resource %s is asked for twice", s.Resource))
		}
		seen[s.Resource] = true
		if len(s.Verbs) == 0 {
			return refuse(RefusedScope, fmt.Sprintf("resource %s names no verbs", s.Resource))
		}
		for _, v := range s.Verbs {
			if !v.Valid() {
				return refuse(RefusedScope, fmt.Sprintf("verb %q is not in the vocabulary", v))
			}
			if v == VerbCommand && s.Resource != ResourceDeliveryUnits {
				return refuse(RefusedScope, fmt.Sprintf("only delivery units take commands, not %s", s.Resource))
			}
			if v == VerbCommand && s.Resource.ClusterWide() {
				return refuse(RefusedScope, "cluster-wide resources are read-only")
			}
		}
		if s.Resource.ClusterWide() {
			if len(s.Namespaces) != 0 {
				return refuse(RefusedScope, fmt.Sprintf("%s is cluster-wide and takes no namespaces", s.Resource))
			}
			continue
		}
		if len(s.Namespaces) == 0 {
			return refuse(RefusedScope, fmt.Sprintf("%s must name its namespaces; an agent is never granted every namespace", s.Resource))
		}
		for _, ns := range s.Namespaces {
			if ns == "" || ns == "*" {
				return refuse(RefusedScope, fmt.Sprintf("%s names a wildcard namespace", s.Resource))
			}
			if !p.allows(s.Resource, ns) {
				return refuse(RefusedScope, fmt.Sprintf("namespace %s is not one Alethia manages for %s", ns, s.Resource))
			}
		}
	}
	return nil
}

// Grants is the set of scopes a session holds, indexed for Authorize.
type Grants struct {
	byResource map[Resource]Scope
}

// NewGrants indexes granted scopes. Callers pass scopes that passed ValidateScopes.
func NewGrants(scopes []Scope) Grants {
	g := Grants{byResource: map[Resource]Scope{}}
	for _, s := range scopes {
		g.byResource[s.Resource] = s
	}
	return g
}

// Scopes returns the granted scopes sorted by resource, for a Welcome.
func (g Grants) Scopes() []Scope {
	out := make([]Scope, 0, len(g.byResource))
	for _, s := range g.byResource {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Resource < out[j].Resource })
	return out
}

// Allows reports whether the grants cover verb on resource in namespace ("" for a cluster-wide one).
func (g Grants) Allows(r Resource, v Verb, namespace string) bool {
	s, ok := g.byResource[r]
	if !ok || !slices.Contains(s.Verbs, v) {
		return false
	}
	if r.ClusterWide() {
		return namespace == ""
	}
	return slices.Contains(s.Namespaces, namespace)
}

// Authorize refuses an access the grants do not cover with contract.CodeForbidden.
func (g Grants) Authorize(r Resource, v Verb, namespace string) error {
	if g.Allows(r, v, namespace) {
		return nil
	}
	if namespace == "" {
		return contract.Errorf(contract.CodeForbidden, "the agent holds no %s grant on %s", v, r)
	}
	return contract.Errorf(contract.CodeForbidden, "the agent holds no %s grant on %s in namespace %s", v, r, namespace)
}

// AuthorizeObject refuses a read of one object: always for a Secret, and otherwise unless the grants
// cover workloads in the object's namespace.
func (g Grants) AuthorizeObject(k contract.ResourceKey) error {
	if k.IsSecret() {
		return contract.Errorf(contract.CodeForbidden, "the agent never reads Secret objects")
	}
	return g.Authorize(ResourceWorkloads, VerbRead, k.Namespace)
}

// AgentScopes is the scope request an agent makes for one cluster: everything R-29 allows on the
// managed namespaces, commands on its engine's units, and node and version facts. An agent built from
// this asks for exactly what the policy grants.
func AgentScopes(p Policy) []Scope {
	managed := slices.Clone(p.ManagedNamespaces)
	sort.Strings(managed)
	engine := slices.Clone(p.EngineNamespaces)
	sort.Strings(engine)
	read := []Verb{VerbRead, VerbWatch}
	return []Scope{
		{Resource: ResourceDeliveryUnits, Verbs: []Verb{VerbRead, VerbWatch, VerbCommand}, Namespaces: engine},
		{Resource: ResourceWorkloads, Verbs: read, Namespaces: managed},
		{Resource: ResourcePods, Verbs: read, Namespaces: managed},
		{Resource: ResourcePodLogs, Verbs: []Verb{VerbRead}, Namespaces: managed},
		{Resource: ResourceEvents, Verbs: read, Namespaces: managed},
		{Resource: ResourceMetrics, Verbs: []Verb{VerbRead}, Namespaces: managed},
		{Resource: ResourceNodes, Verbs: read},
		{Resource: ResourceVersion, Verbs: []Verb{VerbRead}},
	}
}
