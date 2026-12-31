// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package contract

import (
	"errors"
	"fmt"
	"testing"
)

// TestEveryActionAndReadHasACapability: "is this supported" has one answer per action and read.
func TestEveryActionAndReadHasACapability(t *testing.T) {
	for _, a := range Actions {
		if !a.Valid() || !a.Capability().Valid() {
			t.Errorf("action %s maps to capability %q", a, a.Capability())
		}
	}
	for _, k := range ReadKinds {
		if !k.Valid() || !k.Capability().Valid() {
			t.Errorf("read %s maps to capability %q", k, k.Capability())
		}
	}
	if Action("x").Capability() != "" || ReadKind("x").Capability() != "" {
		t.Error("an unknown action or read maps to a capability")
	}
}

// TestVocabulariesRejectEngineValues: an engine's own spelling is not a member of the vocabulary.
func TestVocabulariesRejectEngineValues(t *testing.T) {
	checks := map[string]bool{
		"sync Synced":         SyncState("Synced").Valid(),
		"health Healthy":      HealthState("Healthy").Valid(),
		"phase Running":       OperationPhase("Running").Valid(),
		"kind Application":    UnitKind("Application").Valid(),
		"change SyncStatus":   ChangeKind("SyncStatus").Valid(),
		"capability teleport": Capability("teleport").Valid(),
		"diff Changed":        DiffChange("Changed").Valid(),
		"code NotFound":       Code("NotFound").Valid(),
	}
	for name, ok := range checks {
		if ok {
			t.Errorf("%s is accepted", name)
		}
	}
	for _, s := range SyncStates {
		if !s.Valid() {
			t.Errorf("sync %s rejected", s)
		}
	}
	for _, h := range HealthStates {
		if !h.Valid() {
			t.Errorf("health %s rejected", h)
		}
	}
	for _, c := range ChangeKinds {
		if !c.Valid() {
			t.Errorf("change %s rejected", c)
		}
	}
	for _, k := range UnitKinds {
		if !k.Valid() {
			t.Errorf("unit kind %s rejected", k)
		}
	}
	for _, c := range Codes {
		if !c.Valid() {
			t.Errorf("code %s rejected", c)
		}
	}
}

// TestOperationDone: only final phases are done.
func TestOperationDone(t *testing.T) {
	for _, p := range OperationPhases {
		want := p != OperationRunning && p != OperationTerminating
		if p.Done() != want || !p.Valid() {
			t.Errorf("%s: done=%v", p, p.Done())
		}
	}
}

// TestMutates: refresh and terminate change nothing that runs; every other action does.
func TestMutates(t *testing.T) {
	for _, a := range Actions {
		want := a != ActionRefresh && a != ActionHardRefresh && a != ActionTerminate
		if a.Mutates() != want {
			t.Errorf("%s: mutates=%v", a, a.Mutates())
		}
	}
}

// TestCommandValidate: each malformed command is refused with invalid_argument.
func TestCommandValidate(t *testing.T) {
	ok := Command{ID: "c", Unit: UnitRef{Namespace: "n", Name: "u"}, Action: ActionSync, Requester: "p", ApprovalID: "a"}
	if err := ok.Validate(); err != nil {
		t.Fatalf("a valid command: %v", err)
	}
	rb := ok
	rb.Action, rb.HistoryID, rb.Reason = ActionRollback, "1", "broken"
	if err := rb.Validate(); err != nil {
		t.Fatalf("a valid rollback: %v", err)
	}
	mut := map[string]func(*Command){
		"no id":             func(c *Command) { c.ID = "" },
		"no unit":           func(c *Command) { c.Unit = UnitRef{} },
		"bad action":        func(c *Command) { c.Action = "explode" },
		"no requester":      func(c *Command) { c.Requester = "" },
		"no approval":       func(c *Command) { c.ApprovalID = "" },
		"rollback no entry": func(c *Command) { c.Action, c.Reason = ActionRollback, "r" },
		"rollback no why":   func(c *Command) { c.Action, c.HistoryID = ActionRollback, "1" },
		"commit on restart": func(c *Command) { c.Action, c.Commit = ActionRestart, "abc" },
	}
	for name, m := range mut {
		c := ok
		m(&c)
		if CodeOf(c.Validate()) != CodeInvalidArgument {
			t.Errorf("%s: %v", name, c.Validate())
		}
	}
}

// TestLimits: defaults fill zero values and maxima clamp.
func TestLimits(t *testing.T) {
	if l := (Limits{}).Effective(); l.MaxItems != DefaultMaxItems || l.MaxBytes != DefaultMaxBytes {
		t.Errorf("defaults %+v", l)
	}
	if l := (Limits{MaxItems: 1 << 30, MaxBytes: 1 << 30}).Effective(); l.MaxItems != MaxMaxItems || l.MaxBytes != MaxMaxBytes {
		t.Errorf("clamp %+v", l)
	}
	if l := (Limits{MaxItems: 5, MaxBytes: 7}).Effective(); l.MaxItems != 5 || l.MaxBytes != 7 {
		t.Errorf("passthrough %+v", l)
	}
}

// TestErrors: typed refusals survive wrapping; anything else narrows to internal_error.
func TestErrors(t *testing.T) {
	if CodeOf(nil) != "" {
		t.Error("nil has a code")
	}
	wrapped := fmt.Errorf("context: %w", Errorf(CodeConflict, "busy %s", ActionSync))
	if CodeOf(wrapped) != CodeConflict || AsError(wrapped).Message != "busy sync" {
		t.Errorf("wrapped refusal: %v", wrapped)
	}
	plain := errors.New("kube: connection refused at 10.0.0.1")
	if CodeOf(plain) != CodeInternal || AsError(plain).Message == plain.Error() {
		t.Error("an untyped error leaks its detail")
	}
	u := Unsupported("Engine", CapRollback, "")
	if u.Code != CodeUnsupported || u.Capability != CapRollback || u.Reason == "" || u.Error() == "" {
		t.Errorf("unsupported with no reason: %+v", u)
	}
}

// TestEngineInfoSupports: a stated capability answers as stated; an unstated one is unsupported.
func TestEngineInfoSupports(t *testing.T) {
	info := EngineInfo{Capabilities: []CapabilityState{{Capability: CapSync, Supported: true}, {Capability: CapRollback, Reason: "no"}}}
	if ok, _ := info.Supports(CapSync); !ok {
		t.Error("sync")
	}
	if ok, why := info.Supports(CapRollback); ok || why != "no" {
		t.Error("rollback")
	}
	if ok, why := info.Supports(CapEvents); ok || why == "" {
		t.Error("unstated")
	}
}

// TestKeys: refs and keys render and classify.
func TestKeys(t *testing.T) {
	r := UnitRef{Namespace: "n", Name: "u"}
	if r.String() != "n/u" || r.IsZero() || !(UnitRef{}).IsZero() {
		t.Error("UnitRef")
	}
	if !(ResourceKey{Kind: "Secret"}).IsSecret() || (ResourceKey{Group: "x.io", Kind: "Secret"}).IsSecret() {
		t.Error("IsSecret must match the core Secret only")
	}
	if (ResourceKey{Group: "apps", Kind: "Deployment", Namespace: "n", Name: "a"}).String() != "apps/Deployment/n/a" {
		t.Error("ResourceKey.String")
	}
}
