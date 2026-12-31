// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package contract

import (
	"context"
	"time"
)

// Engine is the seam every delivery engine sits behind. The cluster agent holds exactly one Engine for
// its cluster and serves the agent protocol from it; nothing else calls an engine.
//
// Every method:
//   - honours ctx: a cancelled context returns promptly with ctx.Err() (wrapped or bare);
//   - returns an *Error for every refusal it can name (not found, unsupported, forbidden, invalid,
//     conflict), so the protocol can carry a stable code;
//   - returns CodeUnsupported, with the reason EngineInfo states, for a capability the engine lacks.
type Engine interface {
	// Info describes the engine and states every capability. It never fails and never blocks.
	Info() EngineInfo

	// List returns every unit the engine delivers in the given environment ("" for all), as snapshots,
	// sorted by Unit.Ref.String().
	List(ctx context.Context, environment string) ([]Snapshot, error)

	// Get returns one unit's snapshot, or CodeNotFound.
	Get(ctx context.Context, ref UnitRef) (Snapshot, error)

	// Watch streams deltas from the cursor. A zero cursor starts with one ChangeObserved delta per unit
	// (a full resync) and then follows changes. A known cursor resumes strictly after it; a cursor the
	// engine can no longer resume from returns CodeCursorExpired so the caller resyncs. The channel is
	// closed when ctx ends.
	Watch(ctx context.Context, from Cursor) (<-chan Delta, error)

	// Read answers one bounded, on-demand read. Results are fetched live and are not stored above the
	// adapter, except history, which the control plane keeps in full.
	Read(ctx context.Context, req ReadRequest) (ReadResult, error)

	// Execute runs one command. It is idempotent on Command.ID: the same ID returns the first receipt
	// and changes nothing. An operation that outlives the call reports progress through Watch.
	//
	// Refusals are checked in this order, so every engine refuses the same command the same way:
	// Command.Validate (CodeInvalidArgument), the capability (CodeUnsupported), the unit and any history
	// entry (CodeNotFound), then the unit's state (CodeConflict — an operation running, auto-sync on for
	// a rollback, nothing running for a terminate; CodeInvalidArgument for sleep or wake on a unit that
	// is not a preview).
	Execute(ctx context.Context, cmd Command) (Receipt, error)
}

// ReadKind names one on-demand read.
type ReadKind string

// The reads an engine answers.
const (
	ReadHistory      ReadKind = "history"
	ReadDiff         ReadKind = "diff"
	ReadManifest     ReadKind = "manifest"
	ReadResourceTree ReadKind = "resource_tree"
	ReadEvents       ReadKind = "events"
	ReadLiveObject   ReadKind = "live_object"
)

// ReadKinds lists every read kind.
var ReadKinds = []ReadKind{ReadHistory, ReadDiff, ReadManifest, ReadResourceTree, ReadEvents, ReadLiveObject}

// Valid reports whether k is a member of the read vocabulary.
func (k ReadKind) Valid() bool { return member(k, ReadKinds) }

// Capability is the capability an engine needs to answer the read.
func (k ReadKind) Capability() Capability {
	switch k {
	case ReadHistory:
		return CapHistory
	case ReadDiff:
		return CapDiff
	case ReadManifest:
		return CapManifest
	case ReadResourceTree:
		return CapResourceTree
	case ReadEvents:
		return CapEvents
	case ReadLiveObject:
		return CapLiveObject
	}
	return ""
}

// Limits bound a read. Zero fields take the defaults below; values above the maxima are clamped.
type Limits struct {
	// MaxItems caps history entries, events, tree nodes or diff resources.
	MaxItems int `json:"max_items,omitempty"`
	// MaxBytes caps a manifest, a live object or each side of a diff resource.
	MaxBytes int `json:"max_bytes,omitempty"`
}

// The read limits.
const (
	DefaultMaxItems = 100
	MaxMaxItems     = 1000
	DefaultMaxBytes = 256 << 10
	MaxMaxBytes     = 2 << 20
)

// Effective returns the limits with defaults applied and maxima enforced.
func (l Limits) Effective() Limits {
	out := l
	if out.MaxItems <= 0 {
		out.MaxItems = DefaultMaxItems
	}
	if out.MaxItems > MaxMaxItems {
		out.MaxItems = MaxMaxItems
	}
	if out.MaxBytes <= 0 {
		out.MaxBytes = DefaultMaxBytes
	}
	if out.MaxBytes > MaxMaxBytes {
		out.MaxBytes = MaxMaxBytes
	}
	return out
}

// ReadRequest is one on-demand read about one unit. Only the fields the Kind names are read.
type ReadRequest struct {
	Kind   ReadKind `json:"kind"`
	Unit   UnitRef  `json:"unit"`
	Limits Limits   `json:"limits"`

	// History: page after this entry ID (newest first), "" for the first page.
	After string `json:"after,omitempty"`
	// Diff: the two sides.
	From DiffSide `json:"from,omitempty"`
	To   DiffSide `json:"to,omitempty"`
	// Manifest: the commit to render, "" for the running revision.
	Commit string `json:"commit,omitempty"`
	// Events: only events at or after Since (zero = the engine's whole retained window).
	Since time.Time `json:"since,omitempty"`
	// LiveObject: the object to read. A Secret is always refused.
	Object ResourceKey `json:"object,omitempty"`
}

// ReadResult answers a ReadRequest. Exactly the field for the request's Kind is set.
type ReadResult struct {
	Kind ReadKind `json:"kind"`
	// History, newest first. NextAfter is the cursor for the next page, "" at the end.
	History   []HistoryEntry `json:"history,omitempty"`
	NextAfter string         `json:"next_after,omitempty"`
	Diff      *Diff          `json:"diff,omitempty"`
	Manifest  *Manifest      `json:"manifest,omitempty"`
	Tree      *ResourceTree  `json:"tree,omitempty"`
	// Events, newest first.
	Events []Event `json:"events,omitempty"`
	// Object is one live object as YAML.
	Object *Manifest `json:"object,omitempty"`
	// Truncated is true when a list was cut at Limits.MaxItems.
	Truncated bool `json:"truncated,omitempty"`
}

// Command asks an engine to act on one unit. The console's approval gate has already admitted it; the
// adapter's job is to run it once, correctly, and say what happened.
type Command struct {
	// ID is the idempotency key, unique per command. Re-sending the same ID is a no-op that returns the
	// first receipt.
	ID     string  `json:"id"`
	Unit   UnitRef `json:"unit"`
	Action Action  `json:"action"`

	// Commit pins ActionSync to one revision (requires CapRevisionPinning); "" syncs to the tracked head.
	Commit string `json:"commit,omitempty"`
	// HistoryID is the entry ActionRollback returns to. Required for a rollback.
	HistoryID string `json:"history_id,omitempty"`
	// Reason is the person's typed reason. Required for a rollback.
	Reason string `json:"reason,omitempty"`

	// Requester names who asked (a person, an agent for a person, a token) as the console records it.
	Requester string `json:"requester"`
	// ApprovalID is the approval that admitted the command; required for an action that Mutates.
	ApprovalID string `json:"approval_id,omitempty"`
	// JobID ties the command to the console's job for the audit trail.
	JobID string `json:"job_id,omitempty"`
}

// Validate checks the command's shape. It is the first thing every adapter calls in Execute, so a
// malformed command is refused the same way by every engine.
func (c Command) Validate() error {
	switch {
	case c.ID == "":
		return Errorf(CodeInvalidArgument, "a command needs an id (its idempotency key)")
	case c.Unit.IsZero():
		return Errorf(CodeInvalidArgument, "a command needs a unit")
	case !c.Action.Valid():
		return Errorf(CodeInvalidArgument, "unknown action %q", c.Action)
	case c.Requester == "":
		return Errorf(CodeInvalidArgument, "a command needs a requester")
	case c.Action.Mutates() && c.ApprovalID == "":
		return Errorf(CodeInvalidArgument, "action %s changes what runs and needs the approval that admitted it", c.Action)
	case c.Action == ActionRollback && c.HistoryID == "":
		return Errorf(CodeInvalidArgument, "a rollback needs the history entry to return to")
	case c.Action == ActionRollback && c.Reason == "":
		return Errorf(CodeInvalidArgument, "an emergency rollback needs the person's reason")
	case c.Action != ActionSync && c.Commit != "":
		return Errorf(CodeInvalidArgument, "only a sync takes a commit")
	}
	return nil
}

// Receipt is what an engine says after accepting a command.
type Receipt struct {
	CommandID string `json:"command_id"`
	// Accepted is when the engine accepted the command (the first time, on a replay).
	Accepted time.Time `json:"accepted"`
	// Replayed is true when the ID had been executed before and nothing was done this time.
	Replayed bool `json:"replayed"`
	// Operation is the operation the command started or left, as the engine reports it.
	Operation Operation `json:"operation"`
	// AutoSyncPaused is true when the command left auto-sync paused (an emergency rollback always does;
	// the console shows the "Auto-sync paused" banner from it).
	AutoSyncPaused bool `json:"auto_sync_paused"`
}
