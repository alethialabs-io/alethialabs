// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package contract

// SyncState says whether what runs matches what git says.
type SyncState string

// The sync vocabulary. Unknown is an honest "not observed", never a pass.
const (
	SyncSynced    SyncState = "synced"
	SyncOutOfSync SyncState = "out_of_sync"
	SyncUnknown   SyncState = "unknown"
)

// SyncStates lists every sync state, in display order.
var SyncStates = []SyncState{SyncSynced, SyncOutOfSync, SyncUnknown}

// Valid reports whether s is a member of the sync vocabulary.
func (s SyncState) Valid() bool { return member(s, SyncStates) }

// HealthState says whether what runs is working.
type HealthState string

// The health vocabulary. Asleep is a preview scaled to zero on purpose: not degraded, not missing.
const (
	HealthHealthy     HealthState = "healthy"
	HealthProgressing HealthState = "progressing"
	HealthDegraded    HealthState = "degraded"
	HealthSuspended   HealthState = "suspended"
	HealthMissing     HealthState = "missing"
	HealthAsleep      HealthState = "asleep"
	HealthUnknown     HealthState = "unknown"
)

// HealthStates lists every health state, in display order.
var HealthStates = []HealthState{
	HealthHealthy, HealthProgressing, HealthDegraded, HealthSuspended, HealthMissing, HealthAsleep, HealthUnknown,
}

// Valid reports whether h is a member of the health vocabulary.
func (h HealthState) Valid() bool { return member(h, HealthStates) }

// OperationPhase is the phase of the unit's current or last sync-like operation.
type OperationPhase string

// The operation vocabulary. None means no operation has run since the unit was created.
const (
	OperationNone        OperationPhase = "none"
	OperationRunning     OperationPhase = "running"
	OperationTerminating OperationPhase = "terminating"
	OperationSucceeded   OperationPhase = "succeeded"
	OperationFailed      OperationPhase = "failed"
	OperationError       OperationPhase = "error"
)

// OperationPhases lists every operation phase.
var OperationPhases = []OperationPhase{
	OperationNone, OperationRunning, OperationTerminating, OperationSucceeded, OperationFailed, OperationError,
}

// Valid reports whether p is a member of the operation vocabulary.
func (p OperationPhase) Valid() bool { return member(p, OperationPhases) }

// Done reports whether the phase is final (the operation will not change state on its own).
func (p OperationPhase) Done() bool {
	return p == OperationNone || p == OperationSucceeded || p == OperationFailed || p == OperationError
}

// UnitKind says what a delivery unit delivers.
type UnitKind string

// The unit kinds. A service is one of the project's services; an add-on is a catalog add-on Alethia
// seeded (listed with the services, marked "Add-on"); external is a bring-your-own chart or manifest.
const (
	UnitService  UnitKind = "service"
	UnitAddOn    UnitKind = "add_on"
	UnitExternal UnitKind = "external"
)

// UnitKinds lists every unit kind.
var UnitKinds = []UnitKind{UnitService, UnitAddOn, UnitExternal}

// Valid reports whether k is a member of the unit-kind vocabulary.
func (k UnitKind) Valid() bool { return member(k, UnitKinds) }

// ChangeKind names one thing that changed in a Delta. They are the delivery events Activity shows and
// alerts key off.
type ChangeKind string

// The change vocabulary.
const (
	ChangeObserved         ChangeKind = "observed" // first sight of a unit, or a resync after resume
	ChangeSyncStarted      ChangeKind = "sync_started"
	ChangeSyncFinished     ChangeKind = "sync_finished"
	ChangeSyncFailed       ChangeKind = "sync_failed"
	ChangeSyncChanged      ChangeKind = "sync_changed"
	ChangeHealthChanged    ChangeKind = "health_changed"
	ChangeRevisionChanged  ChangeKind = "revision_changed"
	ChangeRolledBack       ChangeKind = "rolled_back"
	ChangeAutoSyncPaused   ChangeKind = "auto_sync_paused"
	ChangeAutoSyncResumed  ChangeKind = "auto_sync_resumed"
	ChangeRestarted        ChangeKind = "restarted"
	ChangeOperationStopped ChangeKind = "operation_terminated"
	ChangeSlept            ChangeKind = "slept"
	ChangeWoke             ChangeKind = "woke"
	ChangeRemoved          ChangeKind = "removed"
)

// ChangeKinds lists every change kind.
var ChangeKinds = []ChangeKind{
	ChangeObserved, ChangeSyncStarted, ChangeSyncFinished, ChangeSyncFailed, ChangeSyncChanged,
	ChangeHealthChanged, ChangeRevisionChanged, ChangeRolledBack, ChangeAutoSyncPaused,
	ChangeAutoSyncResumed, ChangeRestarted, ChangeOperationStopped, ChangeSlept, ChangeWoke, ChangeRemoved,
}

// Valid reports whether c is a member of the change vocabulary.
func (c ChangeKind) Valid() bool { return member(c, ChangeKinds) }

// Capability names one thing an engine may or may not be able to do. Every read and every action maps
// to exactly one capability (CapabilityFor), so "is this supported" has one answer per engine.
type Capability string

// The capability vocabulary.
const (
	CapList            Capability = "list"
	CapWatch           Capability = "watch"
	CapHistory         Capability = "history"
	CapDiff            Capability = "diff"
	CapManifest        Capability = "manifest"
	CapResourceTree    Capability = "resource_tree"
	CapEvents          Capability = "events"
	CapLiveObject      Capability = "live_object"
	CapRefresh         Capability = "refresh"
	CapSync            Capability = "sync"
	CapRestart         Capability = "restart"
	CapRollback        Capability = "rollback"
	CapSuspend         Capability = "suspend"
	CapTerminate       Capability = "terminate_operation"
	CapPreviewSleep    Capability = "preview_sleep"
	CapRevisionPinning Capability = "sync_to_revision"
)

// Capabilities lists every capability. An engine's EngineInfo.Capabilities states each one.
var Capabilities = []Capability{
	CapList, CapWatch, CapHistory, CapDiff, CapManifest, CapResourceTree, CapEvents, CapLiveObject,
	CapRefresh, CapSync, CapRestart, CapRollback, CapSuspend, CapTerminate, CapPreviewSleep, CapRevisionPinning,
}

// Valid reports whether c is a member of the capability vocabulary.
func (c Capability) Valid() bool { return member(c, Capabilities) }

// Action is a command an engine can be asked to run on one unit.
type Action string

// The action vocabulary. ActionRollback is the EMERGENCY rollback (see the package doc); the normal
// rollback is a revert pull request and never reaches an engine.
const (
	ActionRefresh         Action = "refresh"
	ActionHardRefresh     Action = "hard_refresh"
	ActionSync            Action = "sync"
	ActionRestart         Action = "restart"
	ActionRollback        Action = "rollback"
	ActionSuspendAutoSync Action = "suspend_auto_sync"
	ActionResumeAutoSync  Action = "resume_auto_sync"
	ActionTerminate       Action = "terminate_operation"
	ActionSleep           Action = "sleep"
	ActionWake            Action = "wake"
)

// Actions lists every action.
var Actions = []Action{
	ActionRefresh, ActionHardRefresh, ActionSync, ActionRestart, ActionRollback,
	ActionSuspendAutoSync, ActionResumeAutoSync, ActionTerminate, ActionSleep, ActionWake,
}

// Valid reports whether a is a member of the action vocabulary.
func (a Action) Valid() bool { return member(a, Actions) }

// Capability is the capability an engine needs to run the action.
func (a Action) Capability() Capability {
	switch a {
	case ActionRefresh, ActionHardRefresh:
		return CapRefresh
	case ActionSync:
		return CapSync
	case ActionRestart:
		return CapRestart
	case ActionRollback:
		return CapRollback
	case ActionSuspendAutoSync, ActionResumeAutoSync:
		return CapSuspend
	case ActionTerminate:
		return CapTerminate
	case ActionSleep, ActionWake:
		return CapPreviewSleep
	}
	return ""
}

// Mutates reports whether the action can change what runs in the cluster. Refresh only re-reads git and
// the cluster; terminate only stops an operation. Everything else changes running state, so the console
// routes it through the approval gate before it is sent.
func (a Action) Mutates() bool {
	return a != ActionRefresh && a != ActionHardRefresh && a != ActionTerminate
}

// member reports whether v is one of set.
func member[T comparable](v T, set []T) bool {
	for _, s := range set {
		if s == v {
			return true
		}
	}
	return false
}
