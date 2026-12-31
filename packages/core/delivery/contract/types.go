// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package contract

import "time"

// UnitRef addresses one delivery unit inside one engine on one cluster. Namespace and Name are the
// engine's own address for the unit, opaque to everything above the adapter: callers store and echo
// them, never parse them.
type UnitRef struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
}

// String renders the ref as namespace/name, the form stored as a deployment's engine reference.
func (r UnitRef) String() string { return r.Namespace + "/" + r.Name }

// IsZero reports whether the ref names nothing.
func (r UnitRef) IsZero() bool { return r.Namespace == "" && r.Name == "" }

// Unit is one delivery unit: one service (or add-on, or external chart) in one environment. There is
// exactly one unit per service per environment.
type Unit struct {
	Ref  UnitRef  `json:"ref"`
	Kind UnitKind `json:"kind"`
	// Service is the Alethia service (or add-on id) the unit delivers. Empty only for UnitExternal.
	Service string `json:"service,omitempty"`
	// Environment is the Alethia environment the unit belongs to.
	Environment string `json:"environment"`
	// Source is where the desired state comes from.
	Source Source `json:"source"`
	// Destination is where it is applied.
	Destination Destination `json:"destination"`
	// Policy is how the engine reconciles it.
	Policy SyncPolicy `json:"policy"`
	// Preview is set for a pull-request preview unit, nil otherwise.
	Preview *Preview `json:"preview,omitempty"`
}

// Source is the git location of a unit's desired state.
type Source struct {
	RepoURL string `json:"repo_url"`
	Path    string `json:"path"`
	// TargetRevision is what the unit tracks: a branch, tag or commit.
	TargetRevision string `json:"target_revision"`
}

// Destination is where a unit's objects are applied. Every object the unit owns lives in Namespace.
type Destination struct {
	Namespace string `json:"namespace"`
}

// SyncPolicy is how the engine reconciles a unit.
type SyncPolicy struct {
	// AutoSync is true when the engine applies every new revision by itself.
	AutoSync bool `json:"auto_sync"`
	SelfHeal bool `json:"self_heal"`
	Prune    bool `json:"prune"`
}

// Preview identifies a pull-request preview unit.
type Preview struct {
	PullRequest int    `json:"pull_request"`
	Branch      string `json:"branch"`
	// Asleep is true when the preview has been scaled to zero; its health then reads HealthAsleep.
	Asleep bool `json:"asleep"`
	// IdleSince is when the preview last served traffic, when the engine or agent knows it.
	IdleSince *time.Time `json:"idle_since,omitempty"`
}

// Revision is what runs: the commit the engine applied and the images that commit deploys.
type Revision struct {
	// Commit is the full git commit SHA the unit is synced to.
	Commit string `json:"commit"`
	// Images are the container images the revision runs, each pinned by digest when the engine can see
	// one. Order is stable (by container name).
	Images []Image `json:"images,omitempty"`
	// Version is the human version label (an image tag or chart version), when there is one.
	Version string `json:"version,omitempty"`
}

// Image is one container image of a revision.
type Image struct {
	Container  string `json:"container"`
	Repository string `json:"repository"`
	Tag        string `json:"tag,omitempty"`
	// Digest is "sha256:<64 hex>", or empty when the engine cannot see the digest.
	Digest string `json:"digest,omitempty"`
}

// Status is a unit's observed state.
type Status struct {
	Sync      SyncState   `json:"sync"`
	Health    HealthState `json:"health"`
	Revision  Revision    `json:"revision"`
	Operation Operation   `json:"operation"`
	// HealthDetail and SyncDetail are one-line explanations ("2 of 3 pods fail readiness").
	HealthDetail string `json:"health_detail,omitempty"`
	SyncDetail   string `json:"sync_detail,omitempty"`
	// Conditions are the engine's warnings and errors about the unit, mapped to the neutral shape.
	Conditions []Condition `json:"conditions,omitempty"`
	// ObservedAt is when the status was read from the cluster. A reader older than its window shows it
	// as stale with its age, never as current (STD-04 D6).
	ObservedAt time.Time `json:"observed_at"`
}

// Operation is a unit's current or last operation.
type Operation struct {
	Phase   OperationPhase `json:"phase"`
	Message string         `json:"message,omitempty"`
	// Action is what started it, when the engine can tell.
	Action     Action     `json:"action,omitempty"`
	StartedAt  *time.Time `json:"started_at,omitempty"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
	// CommandID is the Command.ID that started it, when it was started through this contract.
	CommandID string `json:"command_id,omitempty"`
}

// Condition is one engine-reported warning or error.
type Condition struct {
	// Severity is "warning" or "error".
	Severity string    `json:"severity"`
	Message  string    `json:"message"`
	Since    time.Time `json:"since"`
}

// Snapshot is a unit together with its observed status.
type Snapshot struct {
	Unit   Unit   `json:"unit"`
	Status Status `json:"status"`
}

// Initiator says who or what started a deployment. The engine reports what it knows; the console joins
// the person, agent or token from its own records via Command.Requester.
type Initiator struct {
	// Automated is true when the engine started it by itself (auto-sync on a new commit).
	Automated bool `json:"automated"`
	// Requester is the Command.Requester when it was started through this contract.
	Requester string `json:"requester,omitempty"`
}

// HistoryEntry is one revision a unit has run.
type HistoryEntry struct {
	// ID is stable for the unit's lifetime and is what an emergency rollback targets.
	ID         string    `json:"id"`
	Revision   Revision  `json:"revision"`
	StartedAt  time.Time `json:"started_at"`
	DeployedAt time.Time `json:"deployed_at"`
	Initiator  Initiator `json:"initiator"`
	Source     Source    `json:"source"`
}

// ResourceKey addresses one Kubernetes object.
type ResourceKey struct {
	Group     string `json:"group,omitempty"`
	Version   string `json:"version,omitempty"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace,omitempty"`
	Name      string `json:"name"`
}

// IsSecret reports whether the key names a core Secret, which is never read.
func (k ResourceKey) IsSecret() bool { return k.Group == "" && k.Kind == "Secret" }

// String renders the key as group/kind/namespace/name.
func (k ResourceKey) String() string {
	return k.Group + "/" + k.Kind + "/" + k.Namespace + "/" + k.Name
}

// ResourceNode is one object in a unit's live resource tree. It carries status, never data.
type ResourceNode struct {
	Key     ResourceKey   `json:"key"`
	UID     string        `json:"uid,omitempty"`
	Parents []ResourceKey `json:"parents,omitempty"`
	Health  HealthState   `json:"health"`
	Sync    SyncState     `json:"sync"`
	// Images are the images a workload node runs.
	Images []string `json:"images,omitempty"`
	// Info is short display facts ("Ready 2/3", "Restarts 4"); never an object's data.
	Info      []string  `json:"info,omitempty"`
	CreatedAt time.Time `json:"created_at"`
}

// ResourceTree is a unit's live object tree, read from the cluster and never stored.
type ResourceTree struct {
	Nodes      []ResourceNode `json:"nodes"`
	Truncated  bool           `json:"truncated"`
	ObservedAt time.Time      `json:"observed_at"`
}

// EventSource says where an event came from.
type EventSource string

// The event sources.
const (
	EventFromEngine     EventSource = "engine"
	EventFromKubernetes EventSource = "kubernetes"
)

// Event is one delivery or Kubernetes event about a unit.
type Event struct {
	Time   time.Time   `json:"time"`
	Source EventSource `json:"source"`
	// Type is "normal" or "warning".
	Type    string       `json:"type"`
	Reason  string       `json:"reason"`
	Message string       `json:"message"`
	Object  *ResourceKey `json:"object,omitempty"`
}

// Manifest is the YAML a unit renders from git at one revision, with Secret data redacted.
type Manifest struct {
	Revision  string `json:"revision"`
	YAML      string `json:"yaml"`
	Truncated bool   `json:"truncated"`
}

// DiffSide is one side of a comparison: a revision from history, or what runs in the cluster now.
type DiffSide struct {
	// Commit is the revision to render. Ignored when Live is true.
	Commit string `json:"commit,omitempty"`
	// Live compares against the objects in the cluster now.
	Live bool `json:"live,omitempty"`
}

// DiffChange says how one object differs between two sides.
type DiffChange string

// The change kinds of a diff.
const (
	DiffAdded    DiffChange = "added"
	DiffRemoved  DiffChange = "removed"
	DiffModified DiffChange = "modified"
)

// DiffChanges lists every diff change.
var DiffChanges = []DiffChange{DiffAdded, DiffRemoved, DiffModified}

// Valid reports whether c is a member of the diff-change vocabulary.
func (c DiffChange) Valid() bool { return member(c, DiffChanges) }

// ResourceDiff is one object that differs.
type ResourceDiff struct {
	Key    ResourceKey `json:"key"`
	Change DiffChange  `json:"change"`
	// Before and After are the object's YAML on each side (empty for the side it is missing from),
	// with Secret data redacted.
	Before string `json:"before,omitempty"`
	After  string `json:"after,omitempty"`
}

// Diff is the difference between two sides. An empty Resources means they render the same.
type Diff struct {
	From      DiffSide       `json:"from"`
	To        DiffSide       `json:"to"`
	Resources []ResourceDiff `json:"resources"`
	Truncated bool           `json:"truncated"`
}

// Cursor is an opaque position in a watch stream. An adapter mints it; a caller only stores it and
// hands it back to resume. The zero Cursor means "from now, with a full resync".
type Cursor string

// Delta is one observed change to one unit, as the watch stream delivers it.
type Delta struct {
	Cursor  Cursor       `json:"cursor"`
	Unit    UnitRef      `json:"unit"`
	Changes []ChangeKind `json:"changes"`
	// Snapshot is the unit's full state after the change (absent only for ChangeRemoved).
	Snapshot *Snapshot `json:"snapshot,omitempty"`
	At       time.Time `json:"at"`
}

// EngineInfo describes an engine to everything above the adapter.
type EngineInfo struct {
	// Name is the engine's stable identifier as stored (lower-case, no spaces). It is data, not a type:
	// nothing above the adapter branches on it.
	Name string `json:"name"`
	// DisplayName is how the console names the engine, once per page ("Delivered by …").
	DisplayName string `json:"display_name"`
	// Version is the engine's running version.
	Version string `json:"version"`
	// Capabilities states every capability in the vocabulary.
	Capabilities []CapabilityState `json:"capabilities"`
}

// CapabilityState states whether an engine supports one capability, and why not.
type CapabilityState struct {
	Capability Capability `json:"capability"`
	Supported  bool       `json:"supported"`
	// Reason says, in a sentence a person can act on, why the engine cannot do it. Required when
	// Supported is false.
	Reason string `json:"reason,omitempty"`
}

// Supports returns whether the engine supports c, and the reason when it does not. A capability the
// engine did not state reads as unsupported, with a reason saying so.
func (e EngineInfo) Supports(c Capability) (bool, string) {
	for _, s := range e.Capabilities {
		if s.Capability == c {
			return s.Supported, s.Reason
		}
	}
	return false, "the engine does not state this capability"
}
