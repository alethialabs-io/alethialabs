// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package protocol_test

import (
	"bytes"
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
	"github.com/alethialabs-io/alethialabs/packages/core/delivery/fake"
	"github.com/alethialabs-io/alethialabs/packages/core/delivery/protocol"
)

var policy = protocol.Policy{ManagedNamespaces: []string{"staging", "production"}, EngineNamespaces: []string{"delivery-system"}}

// TestAgentScopesAreAdmitted: what an agent asks for by default is exactly what the policy grants.
func TestAgentScopesAreAdmitted(t *testing.T) {
	if r := protocol.ValidateScopes(protocol.AgentScopes(policy), policy); r != nil {
		t.Fatalf("the agent's own scopes are refused: %v", r)
	}
}

// TestValidateScopesRefuses: each rule of R-29 refuses the session.
func TestValidateScopesRefuses(t *testing.T) {
	read := []protocol.Verb{protocol.VerbRead}
	cases := map[string][]protocol.Scope{
		"nothing asked":        nil,
		"secrets":              {{Resource: "secrets", Verbs: read, Namespaces: []string{"staging"}}},
		"rbac":                 {{Resource: "clusterroles", Verbs: read}},
		"twice":                {{Resource: protocol.ResourcePods, Verbs: read, Namespaces: []string{"staging"}}, {Resource: protocol.ResourcePods, Verbs: read, Namespaces: []string{"staging"}}},
		"no verbs":             {{Resource: protocol.ResourcePods, Namespaces: []string{"staging"}}},
		"unknown verb":         {{Resource: protocol.ResourcePods, Verbs: []protocol.Verb{"delete"}, Namespaces: []string{"staging"}}},
		"command on pods":      {{Resource: protocol.ResourcePods, Verbs: []protocol.Verb{protocol.VerbCommand}, Namespaces: []string{"staging"}}},
		"command on nodes":     {{Resource: protocol.ResourceNodes, Verbs: []protocol.Verb{protocol.VerbCommand}}},
		"nodes in a namespace": {{Resource: protocol.ResourceNodes, Verbs: read, Namespaces: []string{"staging"}}},
		"every namespace":      {{Resource: protocol.ResourcePods, Verbs: read}},
		"wildcard":             {{Resource: protocol.ResourcePods, Verbs: read, Namespaces: []string{"*"}}},
		"empty namespace":      {{Resource: protocol.ResourcePods, Verbs: read, Namespaces: []string{""}}},
		"unmanaged namespace":  {{Resource: protocol.ResourcePods, Verbs: read, Namespaces: []string{"kube-system"}}},
		"units outside engine": {{Resource: protocol.ResourceDeliveryUnits, Verbs: read, Namespaces: []string{"staging"}}},
	}
	for name, scopes := range cases {
		r := protocol.ValidateScopes(scopes, policy)
		if r == nil || r.Code != protocol.RefusedScope || r.Message == "" {
			t.Errorf("%s: want a scope refusal, got %v", name, r)
		}
	}
}

// TestGrants: Allows and Authorize follow the grants exactly; a Secret object is never authorized.
func TestGrants(t *testing.T) {
	g := protocol.NewGrants(protocol.AgentScopes(policy))
	if !g.Allows(protocol.ResourcePods, protocol.VerbRead, "staging") {
		t.Fatal("pods read in a managed namespace is not allowed")
	}
	if g.Allows(protocol.ResourcePods, protocol.VerbRead, "kube-system") {
		t.Fatal("pods read outside the managed namespaces is allowed")
	}
	if g.Allows(protocol.ResourceNodes, protocol.VerbRead, "staging") || !g.Allows(protocol.ResourceNodes, protocol.VerbRead, "") {
		t.Fatal("nodes must be allowed cluster-wide only")
	}
	if g.Allows(protocol.ResourcePodLogs, protocol.VerbWatch, "staging") {
		t.Fatal("a verb not granted is allowed")
	}
	if contract.CodeOf(g.Authorize(protocol.ResourceMetrics, protocol.VerbCommand, "")) != contract.CodeForbidden {
		t.Fatal("an ungranted cluster-wide access is not forbidden")
	}
	secret := contract.ResourceKey{Version: "v1", Kind: "Secret", Namespace: "staging", Name: "db"}
	if contract.CodeOf(g.AuthorizeObject(secret)) != contract.CodeForbidden {
		t.Fatal("a Secret object is authorized")
	}
	dep := contract.ResourceKey{Group: "apps", Kind: "Deployment", Namespace: "staging", Name: "api"}
	if err := g.AuthorizeObject(dep); err != nil {
		t.Fatalf("a Deployment in a managed namespace is refused: %v", err)
	}
	if len(g.Scopes()) != len(protocol.AgentScopes(policy)) {
		t.Fatal("Scopes does not return every grant")
	}
}

// engine builds a reference engine with one unit in staging.
func engine(opts fake.Options) *fake.Engine {
	unit := contract.Unit{
		Ref: contract.UnitRef{Namespace: "delivery-system", Name: "api-staging"}, Kind: contract.UnitService,
		Service: "api", Environment: "staging", Destination: contract.Destination{Namespace: "staging"},
		Policy: contract.SyncPolicy{AutoSync: true},
	}
	rev := fake.SeedRevision{HistoryID: "1", Revision: contract.Revision{Commit: strings.Repeat("a", 40)}, Objects: []fake.SeedObject{
		{Key: contract.ResourceKey{Group: "apps", Version: "v1", Kind: "Deployment", Namespace: "staging", Name: "api"}, YAML: "kind: Deployment\n"},
	}}
	return fake.New(opts, fake.Seed{Units: []fake.SeedUnit{{Unit: unit, Health: contract.HealthHealthy, History: []fake.SeedRevision{rev}}}})
}

// TestAdmit: a valid hello is welcomed with its scopes; each invalid part refuses with its code.
func TestAdmit(t *testing.T) {
	e := engine(fake.Options{})
	hello := protocol.Hello{Protocol: protocol.Version, AgentVersion: "1.0.0", Engine: e.Info(), Scopes: protocol.AgentScopes(policy), Resume: "fake:0"}
	w, r := protocol.Admit(hello, policy, "s-1", 0)
	if r != nil {
		t.Fatalf("Admit: %v", r)
	}
	if w.SessionID != "s-1" || w.HeartbeatSeconds != 30 || w.ResumeFrom != "fake:0" || len(w.Granted) != len(hello.Scopes) {
		t.Fatalf("welcome %+v", w)
	}
	bad := hello
	bad.Protocol = "alethia.delivery/v0"
	if _, r := protocol.Admit(bad, policy, "s", time.Second); r == nil || r.Code != protocol.RefusedProtocol {
		t.Fatalf("an old protocol was admitted: %v", r)
	}
	bad = hello
	bad.AgentVersion = ""
	if _, r := protocol.Admit(bad, policy, "s", time.Second); r == nil || r.Code != protocol.RefusedMessage {
		t.Fatalf("a hello without a version was admitted: %v", r)
	}
	bad = hello
	bad.Engine.Capabilities = bad.Engine.Capabilities[1:]
	if _, r := protocol.Admit(bad, policy, "s", time.Second); r == nil || r.Code != protocol.RefusedEngine {
		t.Fatalf("an engine missing a capability was admitted: %v", r)
	}
}

// TestValidateEngineInfo: each way an engine description can mislead the console is refused.
func TestValidateEngineInfo(t *testing.T) {
	good := engine(fake.Options{}).Info()
	if r := protocol.ValidateEngineInfo(good); r != nil {
		t.Fatalf("a complete engine is refused: %v", r)
	}
	mutate := map[string]func(*contract.EngineInfo){
		"bad name":        func(i *contract.EngineInfo) { i.Name = "Some Engine" },
		"no display name": func(i *contract.EngineInfo) { i.DisplayName = "" },
		"no version":      func(i *contract.EngineInfo) { i.Version = "" },
		"unknown capability": func(i *contract.EngineInfo) {
			i.Capabilities = append(i.Capabilities, contract.CapabilityState{Capability: "teleport", Supported: true})
		},
		"stated twice": func(i *contract.EngineInfo) { i.Capabilities = append(i.Capabilities, i.Capabilities[0]) },
		"no reason": func(i *contract.EngineInfo) {
			i.Capabilities = append([]contract.CapabilityState(nil), i.Capabilities...)
			i.Capabilities[0].Supported = false
		},
	}
	for name, m := range mutate {
		info := good
		info.Capabilities = append([]contract.CapabilityState(nil), good.Capabilities...)
		m(&info)
		if r := protocol.ValidateEngineInfo(info); r == nil || r.Code != protocol.RefusedEngine {
			t.Errorf("%s: want an engine refusal, got %v", name, r)
		}
	}
}

// TestDecode: the decoder admits a well-formed envelope and refuses everything else.
func TestDecode(t *testing.T) {
	var buf bytes.Buffer
	hb := protocol.NewHeartbeat(time.Unix(10, 0).UTC(), time.Unix(5, 0).UTC())
	if err := protocol.Encode(&buf, protocol.Envelope{Type: protocol.TypeHeartbeat, ID: "h-1", Heartbeat: &hb}); err != nil {
		t.Fatal(err)
	}
	e, r := protocol.Decode(buf.Bytes())
	if r != nil || e.Heartbeat == nil || !e.Heartbeat.ClusterObservedAt.Equal(hb.ClusterObservedAt) {
		t.Fatalf("round trip: %v %+v", r, e)
	}
	v := protocol.Version
	refused := map[string]string{
		"not json":        `{`,
		"foreign":         `{"protocol":"other/v1","type":"heartbeat","id":"h","heartbeat":{}}`,
		"unknown type":    `{"protocol":"` + v + `","type":"gossip","id":"h"}`,
		"missing body":    `{"protocol":"` + v + `","type":"ack","id":"h"}`,
		"two bodies":      `{"protocol":"` + v + `","type":"ack","id":"h","ack":{},"heartbeat":{}}`,
		"no id":           `{"protocol":"` + v + `","type":"ack","ack":{}}`,
		"two envelopes":   `{"protocol":"` + v + `","type":"ack","id":"h","ack":{}}{"protocol":"` + v + `","type":"ack","id":"i","ack":{}}`,
		"orphan response": `{"protocol":"` + v + `","type":"response","id":"r","response":{"op":"get","final":true}}`,
	}
	for name, raw := range refused {
		if _, r := protocol.Decode([]byte(raw)); r == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, r := protocol.Decode(make([]byte, protocol.MaxMessageBytes+1)); r == nil {
		t.Error("an oversized message was accepted")
	}
	huge := protocol.PodLogs{Lines: []string{strings.Repeat("x", protocol.MaxMessageBytes)}}
	if err := protocol.Encode(&buf, protocol.Envelope{Type: protocol.TypeResponse, ID: "r", ReplyTo: "q", Response: &protocol.Response{Op: protocol.OpPodLogs, Logs: &huge}}); err == nil {
		t.Error("an oversized envelope was encoded")
	}
}

// cluster is a ClusterReader that records the bounded request it was given.
type cluster struct {
	logs   protocol.PodLogsRequest
	events protocol.EventsRequest
}

// PodLogs records the request.
func (c *cluster) PodLogs(_ context.Context, req protocol.PodLogsRequest) (protocol.PodLogs, error) {
	c.logs = req
	return protocol.PodLogs{Lines: []string{"ready"}}, nil
}

// KubernetesEvents records the request and returns more events than asked.
func (c *cluster) KubernetesEvents(_ context.Context, req protocol.EventsRequest) ([]contract.Event, error) {
	c.events = req
	out := make([]contract.Event, req.Limits.MaxItems+5)
	return out, nil
}

// TestDispatcherClusterReads: log and event reads are bounded and scoped; with no reader they are a
// typed unsupported.
func TestDispatcherClusterReads(t *testing.T) {
	ctx := context.Background()
	c := &cluster{}
	d := protocol.Dispatcher{Engine: engine(fake.Options{}), Cluster: c, Grants: protocol.NewGrants(protocol.AgentScopes(policy))}
	r := d.Handle(ctx, protocol.Request{Op: protocol.OpPodLogs, Logs: &protocol.PodLogsRequest{Namespace: "staging", Pod: "api-0", TailLines: 1 << 20}})
	if r.Error != nil || r.Logs == nil || c.logs.TailLines != protocol.MaxTailLines || c.logs.MaxBytes != contract.DefaultMaxBytes {
		t.Fatalf("log read: %+v, bounded to %+v", r.Error, c.logs)
	}
	r = d.Handle(ctx, protocol.Request{Op: protocol.OpPodLogs, Logs: &protocol.PodLogsRequest{Namespace: "staging", Pod: "api-0"}})
	if c.logs.TailLines != protocol.DefaultTailLines {
		t.Fatalf("default tail %d", c.logs.TailLines)
	}
	r = d.Handle(ctx, protocol.Request{Op: protocol.OpKubernetesEvents, Events: &protocol.EventsRequest{Namespace: "staging", Limits: contract.Limits{MaxItems: 3}}})
	if r.Error != nil || len(r.Events) != 3 {
		t.Fatalf("events read: %+v, %d events", r.Error, len(r.Events))
	}
	for name, req := range map[string]protocol.Request{
		"logs, no pod":          {Op: protocol.OpPodLogs, Logs: &protocol.PodLogsRequest{Namespace: "staging"}},
		"events, no namespace":  {Op: protocol.OpKubernetesEvents, Events: &protocol.EventsRequest{}},
		"read, no body":         {Op: protocol.OpRead},
		"execute, no body":      {Op: protocol.OpExecute},
		"unknown op":            {Op: "teleport"},
		"unknown read kind":     {Op: protocol.OpRead, Read: &contract.ReadRequest{Kind: "x"}},
		"events outside scope":  {Op: protocol.OpKubernetesEvents, Events: &protocol.EventsRequest{Namespace: "kube-system"}},
		"get outside engine ns": {Op: protocol.OpGet, Unit: contract.UnitRef{Namespace: "staging", Name: "x"}},
	} {
		if r := d.Handle(ctx, req); r.Error == nil || !r.Final {
			t.Errorf("%s: answered without a refusal", name)
		}
	}
	bare := protocol.Dispatcher{Engine: d.Engine, Grants: d.Grants}
	for _, req := range []protocol.Request{
		{Op: protocol.OpPodLogs, Logs: &protocol.PodLogsRequest{Namespace: "staging", Pod: "api-0"}},
		{Op: protocol.OpKubernetesEvents, Events: &protocol.EventsRequest{Namespace: "staging"}},
	} {
		if r := bare.Handle(ctx, req); r.Error == nil || r.Error.Code != contract.CodeUnsupported || r.Error.Reason == "" {
			t.Errorf("%s without a cluster reader: %+v", req.Op, r.Error)
		}
	}
}

// treeEngine returns a tree with a Secret node and a node in an ungranted namespace.
type treeEngine struct{ *fake.Engine }

// Read returns a poisoned tree.
func (e treeEngine) Read(ctx context.Context, req contract.ReadRequest) (contract.ReadResult, error) {
	if req.Kind != contract.ReadResourceTree {
		return e.Engine.Read(ctx, req)
	}
	return contract.ReadResult{Kind: req.Kind, Tree: &contract.ResourceTree{Nodes: []contract.ResourceNode{
		{Key: contract.ResourceKey{Group: "apps", Kind: "Deployment", Namespace: "staging", Name: "api"}},
		{Key: contract.ResourceKey{Kind: "Secret", Namespace: "staging", Name: "db"}},
		{Key: contract.ResourceKey{Kind: "Pod", Namespace: "kube-system", Name: "coredns"}},
	}}}, nil
}

// TestDispatcherStripsTree: even an engine that returns them never gets a Secret node or an
// ungranted namespace past the agent.
func TestDispatcherStripsTree(t *testing.T) {
	d := protocol.Dispatcher{Engine: treeEngine{engine(fake.Options{})}, Grants: protocol.NewGrants(protocol.AgentScopes(policy))}
	req := contract.ReadRequest{Kind: contract.ReadResourceTree, Unit: contract.UnitRef{Namespace: "delivery-system", Name: "api-staging"}}
	r := d.Handle(context.Background(), protocol.Request{Op: protocol.OpRead, Read: &req})
	if r.Error != nil || r.Read == nil || len(r.Read.Tree.Nodes) != 1 || r.Read.Tree.Nodes[0].Key.Kind != "Deployment" {
		t.Fatalf("tree through the agent: %+v %+v", r.Error, r.Read)
	}
}

// TestDispatcherExecute: a granted command reaches the engine and returns its receipt.
func TestDispatcherExecute(t *testing.T) {
	e := engine(fake.Options{})
	d := protocol.Dispatcher{Engine: e, Grants: protocol.NewGrants(protocol.AgentScopes(policy))}
	c := contract.Command{ID: "c-1", Unit: contract.UnitRef{Namespace: "delivery-system", Name: "api-staging"}, Action: contract.ActionRefresh, Requester: "person:a"}
	r := d.Handle(context.Background(), protocol.Request{Op: protocol.OpExecute, Command: &c})
	if r.Error != nil || r.Receipt == nil || r.Receipt.CommandID != "c-1" {
		t.Fatalf("execute: %+v %+v", r.Error, r.Receipt)
	}
	g := d.Handle(context.Background(), protocol.Request{Op: protocol.OpGet, Unit: c.Unit})
	if g.Error != nil || g.Snapshot == nil {
		t.Fatalf("get: %+v", g.Error)
	}
	bad := c
	bad.ID = ""
	if r := d.Handle(context.Background(), protocol.Request{Op: protocol.OpExecute, Command: &bad}); r.Error == nil || r.Error.Code != contract.CodeInvalidArgument {
		t.Fatalf("an invalid command: %+v", r.Error)
	}
}

// TestRBACNeverGrantsSecrets: the rules rendered from the agent's scopes name no Secret, no RBAC object,
// no wildcard and no write verb outside the engine's units, and every rule is namespaced but nodes.
func TestRBACNeverGrantsSecrets(t *testing.T) {
	units := protocol.UnitResources{APIGroup: "delivery.example.test", Resources: []string{"units"}, CommandVerbs: []string{"patch", "*", "delete", "create", "escalate"}}
	rules := protocol.RBACRules(protocol.AgentScopes(policy), units)
	if len(rules) == 0 {
		t.Fatal("no rules rendered")
	}
	forbidden := map[string]bool{"secrets": true, "roles": true, "rolebindings": true, "clusterroles": true, "clusterrolebindings": true, "serviceaccounts/token": true, "*": true}
	writes := map[string]bool{"create": true, "update": true, "delete": true, "deletecollection": true, "*": true, "escalate": true, "bind": true, "impersonate": true}
	for _, r := range rules {
		for _, res := range r.Resources {
			if forbidden[res] {
				t.Fatalf("rule %+v grants %s", r, res)
			}
		}
		for _, g := range r.APIGroups {
			if g == "*" || g == "rbac.authorization.k8s.io" {
				t.Fatalf("rule %+v grants API group %q", r, g)
			}
		}
		for _, v := range r.Verbs {
			if writes[v] {
				t.Fatalf("rule %+v grants write verb %s", r, v)
			}
			if v == "patch" && !slices.Contains(r.APIGroups, units.APIGroup) {
				t.Fatalf("rule %+v patches something other than the engine's units", r)
			}
		}
		if r.Namespace == "" && !slices.Equal(r.Resources, []string{"nodes"}) {
			t.Fatalf("cluster-wide rule %+v is not node facts", r)
		}
		if r.Namespace != "" && r.Namespace != "delivery-system" && !slices.Contains(policy.ManagedNamespaces, r.Namespace) {
			t.Fatalf("rule %+v is in an unmanaged namespace", r)
		}
	}
}
