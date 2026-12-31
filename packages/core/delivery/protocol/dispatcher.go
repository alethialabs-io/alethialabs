// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package protocol

import (
	"context"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
)

// ClusterReader is the agent's direct, engine-independent reads: pod logs and Kubernetes events in a
// managed namespace. A nil ClusterReader answers both with contract.CodeUnsupported.
type ClusterReader interface {
	// PodLogs reads one container's logs, already bounded by the request.
	PodLogs(ctx context.Context, req PodLogsRequest) (PodLogs, error)
	// KubernetesEvents reads the events in one namespace, newest first, bounded by req.Limits.
	KubernetesEvents(ctx context.Context, req EventsRequest) ([]contract.Event, error)
}

// Dispatcher is the agent side of a session: it answers each Request from one Engine and one
// ClusterReader, refusing anything the session's grants do not cover BEFORE the engine is called, and
// stripping from every answer anything the grants do not cover after. It holds no engine-specific
// logic, so the same agent serves any engine.
type Dispatcher struct {
	Engine  contract.Engine
	Cluster ClusterReader
	Grants  Grants
}

// Handle answers one request. It never returns a Go error: every refusal is a Response with Error set,
// so the console always receives a typed answer.
func (d Dispatcher) Handle(ctx context.Context, req Request) Response {
	resp, err := d.handle(ctx, req)
	if err != nil {
		return Response{Op: req.Op, Error: contract.AsError(err), Final: true}
	}
	resp.Op = req.Op
	resp.Final = true
	return resp
}

// handle routes one request.
func (d Dispatcher) handle(ctx context.Context, req Request) (Response, error) {
	switch req.Op {
	case OpList:
		return d.list(ctx, req.Environment)
	case OpGet:
		if err := d.Grants.Authorize(ResourceDeliveryUnits, VerbRead, req.Unit.Namespace); err != nil {
			return Response{}, err
		}
		s, err := d.Engine.Get(ctx, req.Unit)
		if err != nil {
			return Response{}, err
		}
		return Response{Snapshot: &s}, nil
	case OpRead:
		if req.Read == nil {
			return Response{}, contract.Errorf(contract.CodeInvalidArgument, "a read request carries no read")
		}
		return d.read(ctx, *req.Read)
	case OpExecute:
		if req.Command == nil {
			return Response{}, contract.Errorf(contract.CodeInvalidArgument, "an execute request carries no command")
		}
		if err := d.Grants.Authorize(ResourceDeliveryUnits, VerbCommand, req.Command.Unit.Namespace); err != nil {
			return Response{}, err
		}
		r, err := d.Engine.Execute(ctx, *req.Command)
		if err != nil {
			return Response{}, err
		}
		return Response{Receipt: &r}, nil
	case OpPodLogs:
		return d.podLogs(ctx, req.Logs)
	case OpKubernetesEvents:
		return d.kubeEvents(ctx, req.Events)
	}
	return Response{}, contract.Errorf(contract.CodeInvalidArgument, "unknown request op %q", req.Op)
}

// list answers OpList with only the units in granted engine namespaces.
func (d Dispatcher) list(ctx context.Context, env string) (Response, error) {
	all, err := d.Engine.List(ctx, env)
	if err != nil {
		return Response{}, err
	}
	out := make([]contract.Snapshot, 0, len(all))
	for _, s := range all {
		if d.Grants.Allows(ResourceDeliveryUnits, VerbRead, s.Unit.Ref.Namespace) {
			out = append(out, s)
		}
	}
	return Response{Snapshots: out}, nil
}

// read answers OpRead. A live-object read is authorized on the object itself (a Secret never passes);
// a resource-tree read additionally needs workloads in the unit's destination namespace, and nodes the
// grants do not cover, and every Secret node, are dropped from the answer.
func (d Dispatcher) read(ctx context.Context, rr contract.ReadRequest) (Response, error) {
	if !rr.Kind.Valid() {
		return Response{}, contract.Errorf(contract.CodeInvalidArgument, "unknown read kind %q", rr.Kind)
	}
	if err := d.Grants.Authorize(ResourceDeliveryUnits, VerbRead, rr.Unit.Namespace); err != nil {
		return Response{}, err
	}
	if rr.Kind == contract.ReadLiveObject {
		if err := d.Grants.AuthorizeObject(rr.Object); err != nil {
			return Response{}, err
		}
	}
	if rr.Kind == contract.ReadResourceTree {
		snap, err := d.Engine.Get(ctx, rr.Unit)
		if err != nil {
			return Response{}, err
		}
		if err := d.Grants.Authorize(ResourceWorkloads, VerbRead, snap.Unit.Destination.Namespace); err != nil {
			return Response{}, err
		}
	}
	res, err := d.Engine.Read(ctx, rr)
	if err != nil {
		return Response{}, err
	}
	if res.Tree != nil {
		kept := res.Tree.Nodes[:0]
		for _, n := range res.Tree.Nodes {
			if n.Key.IsSecret() || !d.Grants.Allows(ResourceWorkloads, VerbRead, n.Key.Namespace) {
				continue
			}
			kept = append(kept, n)
		}
		res.Tree.Nodes = kept
	}
	return Response{Read: &res}, nil
}

// podLogs answers OpPodLogs within the pod_logs grant and the log limits.
func (d Dispatcher) podLogs(ctx context.Context, req *PodLogsRequest) (Response, error) {
	if req == nil || req.Namespace == "" || req.Pod == "" {
		return Response{}, contract.Errorf(contract.CodeInvalidArgument, "a log request names a namespace and a pod")
	}
	if err := d.Grants.Authorize(ResourcePodLogs, VerbRead, req.Namespace); err != nil {
		return Response{}, err
	}
	if d.Cluster == nil {
		return Response{}, noClusterReads()
	}
	bounded := *req
	if bounded.TailLines <= 0 {
		bounded.TailLines = DefaultTailLines
	}
	if bounded.TailLines > MaxTailLines {
		bounded.TailLines = MaxTailLines
	}
	bounded.MaxBytes = contract.Limits{MaxBytes: bounded.MaxBytes}.Effective().MaxBytes
	logs, err := d.Cluster.PodLogs(ctx, bounded)
	if err != nil {
		return Response{}, err
	}
	return Response{Logs: &logs}, nil
}

// kubeEvents answers OpKubernetesEvents within the events grant and the item limit.
func (d Dispatcher) kubeEvents(ctx context.Context, req *EventsRequest) (Response, error) {
	if req == nil || req.Namespace == "" {
		return Response{}, contract.Errorf(contract.CodeInvalidArgument, "an events request names a namespace")
	}
	if err := d.Grants.Authorize(ResourceEvents, VerbRead, req.Namespace); err != nil {
		return Response{}, err
	}
	if d.Cluster == nil {
		return Response{}, noClusterReads()
	}
	bounded := *req
	bounded.Limits = bounded.Limits.Effective()
	evs, err := d.Cluster.KubernetesEvents(ctx, bounded)
	if err != nil {
		return Response{}, err
	}
	if len(evs) > bounded.Limits.MaxItems {
		evs = evs[:bounded.Limits.MaxItems]
	}
	return Response{Events: evs}, nil
}

// NewHeartbeat builds a heartbeat saying when the cluster was last read.
func NewHeartbeat(now, clusterObservedAt time.Time) Heartbeat {
	return Heartbeat{At: now, ClusterObservedAt: clusterObservedAt}
}

// noClusterReads is the refusal for a cluster read on an agent started without a ClusterReader.
func noClusterReads() *contract.Error {
	const reason = "the agent was started without cluster reads"
	return &contract.Error{Code: contract.CodeUnsupported, Message: "this agent cannot read the cluster directly: " + reason, Reason: reason}
}
