// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package fake is an in-memory delivery engine: the second adapter that proves the contract is a real
// seam (GP-X-15), and a test double for anything that consumes contract.Engine.
//
// It behaves like an asynchronous GitOps engine. A command that changes what runs starts an operation
// and returns; Converge finishes every started operation, as time passing would on a real cluster.
// Any capability can be switched off with a reason (Options.Unsupported), so the suite's "unsupported"
// half runs against the same code as its "supported" half.
//
// It passes delivery/conformance in this directory's test, with no change outside this directory.
package fake

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
)

// Options configure a fake engine.
type Options struct {
	// Name, DisplayName and Version describe the engine; defaults "fake", "Fake engine", "0.0.0-test".
	Name        string
	DisplayName string
	Version     string
	// Unsupported switches capabilities off, each with the reason the engine states.
	Unsupported map[contract.Capability]string
	// Now is the clock's start; every read of the clock advances it one second, so timestamps order.
	Now time.Time
}

// Seed is the state a fake engine starts with.
type Seed struct {
	Units []SeedUnit
}

// SeedUnit is one unit to seed.
type SeedUnit struct {
	Unit   contract.Unit
	Health contract.HealthState
	// History is OLDEST first; the last entry is running.
	History []SeedRevision
	// Pending is a commit git has that the unit has not synced.
	Pending *SeedRevision
}

// SeedRevision is one commit and the objects it renders.
type SeedRevision struct {
	HistoryID  string
	Revision   contract.Revision
	StartedAt  time.Time
	DeployedAt time.Time
	Objects    []SeedObject
}

// SeedObject is one rendered object.
type SeedObject struct {
	Key  contract.ResourceKey
	YAML string
}

// Engine is the in-memory engine. It is safe for concurrent use.
type Engine struct {
	mu       sync.Mutex
	opts     Options
	clock    time.Time
	units    map[contract.UnitRef]*unit
	receipts map[string]contract.Receipt
	log      []contract.Delta
	changed  chan struct{}
}

// unit is one unit's state.
type unit struct {
	spec    contract.Unit
	health  contract.HealthState
	history []entry // oldest first
	commits map[string]SeedRevision
	running string // commit
	gitHead string // commit
	op      contract.Operation
	queued  *contract.Command
	events  []contract.Event
	nextID  int
}

// entry is one history entry.
type entry struct {
	id        string
	commit    string
	started   time.Time
	deployed  time.Time
	initiator contract.Initiator
}

var _ contract.Engine = (*Engine)(nil)

// New builds a fake engine seeded with s.
func New(opts Options, s Seed) *Engine {
	if opts.Name == "" {
		opts.Name = "fake"
	}
	if opts.DisplayName == "" {
		opts.DisplayName = "Fake engine"
	}
	if opts.Version == "" {
		opts.Version = "0.0.0-test"
	}
	if opts.Now.IsZero() {
		opts.Now = time.Date(2026, 12, 31, 0, 0, 0, 0, time.UTC)
	}
	e := &Engine{
		opts:     opts,
		clock:    opts.Now,
		units:    map[contract.UnitRef]*unit{},
		receipts: map[string]contract.Receipt{},
		changed:  make(chan struct{}),
	}
	for _, su := range s.Units {
		u := &unit{spec: su.Unit, health: su.Health, commits: map[string]SeedRevision{}, op: contract.Operation{Phase: contract.OperationNone}}
		for _, r := range su.History {
			u.commits[r.Revision.Commit] = r
			u.history = append(u.history, entry{id: r.HistoryID, commit: r.Revision.Commit, started: r.StartedAt, deployed: r.DeployedAt, initiator: contract.Initiator{Automated: true}})
			u.events = append(u.events, contract.Event{Time: r.DeployedAt, Source: contract.EventFromEngine, Type: "normal", Reason: "SyncSucceeded", Message: "synced to " + short(r.Revision.Commit)})
			if n, err := strconv.Atoi(r.HistoryID); err == nil && n >= u.nextID {
				u.nextID = n + 1
			}
		}
		if len(su.History) > 0 {
			u.running = su.History[len(su.History)-1].Revision.Commit
		}
		u.gitHead = u.running
		if su.Pending != nil {
			u.commits[su.Pending.Revision.Commit] = *su.Pending
			u.gitHead = su.Pending.Revision.Commit
		}
		e.units[su.Unit.Ref] = u
	}
	return e
}

// Info describes the engine; every capability is supported unless Options.Unsupported names it.
func (e *Engine) Info() contract.EngineInfo {
	caps := make([]contract.CapabilityState, 0, len(contract.Capabilities))
	for _, c := range contract.Capabilities {
		reason, off := e.opts.Unsupported[c]
		caps = append(caps, contract.CapabilityState{Capability: c, Supported: !off, Reason: reason})
	}
	return contract.EngineInfo{Name: e.opts.Name, DisplayName: e.opts.DisplayName, Version: e.opts.Version, Capabilities: caps}
}

// need refuses a capability the engine was configured without.
func (e *Engine) need(c contract.Capability) error {
	if reason, off := e.opts.Unsupported[c]; off {
		return contract.Unsupported(e.opts.DisplayName, c, reason)
	}
	return nil
}

// now reads and advances the clock. Callers hold mu.
func (e *Engine) now() time.Time {
	e.clock = e.clock.Add(time.Second)
	return e.clock
}

// List returns every unit's snapshot in env ("" for all), sorted by ref.
func (e *Engine) List(ctx context.Context, env string) ([]contract.Snapshot, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := e.need(contract.CapList); err != nil {
		return nil, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	out := []contract.Snapshot{}
	for _, ref := range e.refs() {
		u := e.units[ref]
		if env == "" || u.spec.Environment == env {
			out = append(out, e.snapshot(u))
		}
	}
	return out, nil
}

// refs returns every unit ref, sorted. Callers hold mu.
func (e *Engine) refs() []contract.UnitRef {
	refs := make([]contract.UnitRef, 0, len(e.units))
	for r := range e.units {
		refs = append(refs, r)
	}
	sort.Slice(refs, func(i, j int) bool { return refs[i].String() < refs[j].String() })
	return refs
}

// Get returns one unit's snapshot.
func (e *Engine) Get(ctx context.Context, ref contract.UnitRef) (contract.Snapshot, error) {
	if err := ctx.Err(); err != nil {
		return contract.Snapshot{}, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	u, err := e.lookup(ref)
	if err != nil {
		return contract.Snapshot{}, err
	}
	return e.snapshot(u), nil
}

// lookup finds a unit. Callers hold mu.
func (e *Engine) lookup(ref contract.UnitRef) (*unit, error) {
	u, ok := e.units[ref]
	if !ok {
		return nil, contract.Errorf(contract.CodeNotFound, "no unit %s", ref)
	}
	return u, nil
}

// snapshot renders a unit's state. Callers hold mu.
func (e *Engine) snapshot(u *unit) contract.Snapshot {
	spec := u.spec
	if spec.Preview != nil {
		p := *spec.Preview
		spec.Preview = &p
	}
	sync := contract.SyncSynced
	detail := ""
	if u.running != u.gitHead {
		sync = contract.SyncOutOfSync
		detail = "git is at " + short(u.gitHead)
	}
	return contract.Snapshot{
		Unit: spec,
		Status: contract.Status{
			Sync:       sync,
			SyncDetail: detail,
			Health:     u.health,
			Revision:   u.commits[u.running].Revision,
			Operation:  u.op,
			ObservedAt: e.clock,
		},
	}
}

// Read answers one bounded read.
func (e *Engine) Read(ctx context.Context, req contract.ReadRequest) (contract.ReadResult, error) {
	if err := ctx.Err(); err != nil {
		return contract.ReadResult{}, err
	}
	if !req.Kind.Valid() {
		return contract.ReadResult{}, contract.Errorf(contract.CodeInvalidArgument, "unknown read kind %q", req.Kind)
	}
	if err := e.need(req.Kind.Capability()); err != nil {
		return contract.ReadResult{}, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	u, err := e.lookup(req.Unit)
	if err != nil {
		return contract.ReadResult{}, err
	}
	lim := req.Limits.Effective()
	res := contract.ReadResult{Kind: req.Kind}
	switch req.Kind {
	case contract.ReadHistory:
		res.History, res.NextAfter, err = u.historyPage(req.After, lim.MaxItems)
	case contract.ReadDiff:
		res.Diff, err = u.diff(req.From, req.To, lim)
	case contract.ReadManifest:
		res.Manifest, err = u.manifest(req.Commit, lim.MaxBytes)
	case contract.ReadResourceTree:
		res.Tree = u.tree(lim.MaxItems, e.clock)
	case contract.ReadEvents:
		res.Events, res.Truncated = u.eventPage(req.Since, lim.MaxItems)
	case contract.ReadLiveObject:
		res.Object, err = u.liveObject(req.Object, lim.MaxBytes)
	}
	if err != nil {
		return contract.ReadResult{}, err
	}
	return res, nil
}

// historyPage returns entries newest first after the entry id `after`.
func (u *unit) historyPage(after string, max int) ([]contract.HistoryEntry, string, error) {
	start := 0
	if after != "" {
		start = -1
		for i := len(u.history) - 1; i >= 0; i-- {
			if u.history[i].id == after {
				start = len(u.history) - i
			}
		}
		if start < 0 {
			return nil, "", contract.Errorf(contract.CodeNotFound, "no history entry %s", after)
		}
	}
	var out []contract.HistoryEntry
	next := ""
	for i := len(u.history) - 1 - start; i >= 0; i-- {
		if len(out) == max {
			next = out[len(out)-1].ID
			break
		}
		h := u.history[i]
		out = append(out, contract.HistoryEntry{
			ID: h.id, Revision: u.commits[h.commit].Revision, StartedAt: h.started, DeployedAt: h.deployed,
			Initiator: h.initiator, Source: u.spec.Source,
		})
	}
	return out, next, nil
}

// objects returns the objects one side renders.
func (u *unit) objects(side contract.DiffSide) (map[string]SeedObject, error) {
	commit := side.Commit
	if side.Live {
		commit = u.running
	}
	rev, ok := u.commits[commit]
	if !ok {
		return nil, contract.Errorf(contract.CodeNotFound, "no revision %s", short(commit))
	}
	out := map[string]SeedObject{}
	for _, o := range rev.Objects {
		out[o.Key.String()] = o
	}
	return out, nil
}

// diff compares two sides object by object.
func (u *unit) diff(from, to contract.DiffSide, lim contract.Limits) (*contract.Diff, error) {
	a, err := u.objects(from)
	if err != nil {
		return nil, err
	}
	b, err := u.objects(to)
	if err != nil {
		return nil, err
	}
	keys := map[string]bool{}
	for k := range a {
		keys[k] = true
	}
	for k := range b {
		keys[k] = true
	}
	sorted := make([]string, 0, len(keys))
	for k := range keys {
		sorted = append(sorted, k)
	}
	sort.Strings(sorted)
	d := &contract.Diff{From: from, To: to, Resources: []contract.ResourceDiff{}}
	for _, k := range sorted {
		oa, inA := a[k]
		ob, inB := b[k]
		var rd contract.ResourceDiff
		switch {
		case inA && !inB:
			rd = contract.ResourceDiff{Key: oa.Key, Change: contract.DiffRemoved, Before: clip(redact(oa), lim.MaxBytes)}
		case !inA && inB:
			rd = contract.ResourceDiff{Key: ob.Key, Change: contract.DiffAdded, After: clip(redact(ob), lim.MaxBytes)}
		case oa.YAML != ob.YAML:
			rd = contract.ResourceDiff{Key: oa.Key, Change: contract.DiffModified, Before: clip(redact(oa), lim.MaxBytes), After: clip(redact(ob), lim.MaxBytes)}
		default:
			continue
		}
		if len(d.Resources) == lim.MaxItems {
			d.Truncated = true
			break
		}
		d.Resources = append(d.Resources, rd)
	}
	return d, nil
}

// manifest renders one commit ("" = running) with Secret data redacted.
func (u *unit) manifest(commit string, maxBytes int) (*contract.Manifest, error) {
	if commit == "" {
		commit = u.running
	}
	objs, err := u.objects(contract.DiffSide{Commit: commit})
	if err != nil {
		return nil, err
	}
	keys := make([]string, 0, len(objs))
	for k := range objs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, redact(objs[k]))
	}
	yaml := strings.Join(parts, "---\n")
	return &contract.Manifest{Revision: commit, YAML: clip(yaml, maxBytes), Truncated: len(yaml) > maxBytes}, nil
}

// tree derives the live tree: each rendered object but Secrets, and a ReplicaSet and Pod under each
// Deployment, parents first.
func (u *unit) tree(max int, now time.Time) *contract.ResourceTree {
	objs := u.commits[u.running].Objects
	var nodes []contract.ResourceNode
	sync := contract.SyncSynced
	if u.running != u.gitHead {
		sync = contract.SyncOutOfSync
	}
	for _, o := range objs {
		if o.Key.IsSecret() {
			continue
		}
		n := contract.ResourceNode{Key: o.Key, Health: u.health, Sync: sync, CreatedAt: now}
		nodes = append(nodes, n)
		if o.Key.Kind != "Deployment" || u.health == contract.HealthAsleep {
			continue
		}
		rs := contract.ResourceKey{Group: "apps", Version: "v1", Kind: "ReplicaSet", Namespace: o.Key.Namespace, Name: o.Key.Name + "-" + short(u.running)[:5]}
		pod := contract.ResourceKey{Version: "v1", Kind: "Pod", Namespace: o.Key.Namespace, Name: rs.Name + "-0"}
		var images []string
		for _, img := range u.commits[u.running].Revision.Images {
			images = append(images, img.Repository+"@"+img.Digest)
		}
		nodes = append(nodes,
			contract.ResourceNode{Key: rs, Parents: []contract.ResourceKey{o.Key}, Health: u.health, Sync: sync, CreatedAt: now},
			contract.ResourceNode{Key: pod, Parents: []contract.ResourceKey{rs}, Health: u.health, Sync: sync, Images: images, Info: []string{"Ready 1/1"}, CreatedAt: now},
		)
	}
	t := &contract.ResourceTree{ObservedAt: now}
	if len(nodes) > max {
		nodes, t.Truncated = nodes[:max], true
	}
	t.Nodes = nodes
	return t
}

// eventPage returns events newest first at or after since.
func (u *unit) eventPage(since time.Time, max int) ([]contract.Event, bool) {
	var out []contract.Event
	for i := len(u.events) - 1; i >= 0; i-- {
		ev := u.events[i]
		if !since.IsZero() && ev.Time.Before(since) {
			continue
		}
		if len(out) == max {
			return out, true
		}
		out = append(out, ev)
	}
	return out, false
}

// liveObject reads one object the unit runs. Secrets and other namespaces are refused.
func (u *unit) liveObject(k contract.ResourceKey, maxBytes int) (*contract.Manifest, error) {
	if k.IsSecret() {
		return nil, contract.Errorf(contract.CodeForbidden, "Secret objects are never read")
	}
	if k.Namespace != u.spec.Destination.Namespace {
		return nil, contract.Errorf(contract.CodeForbidden, "object %s is outside the unit's namespace", k)
	}
	for _, o := range u.commits[u.running].Objects {
		if o.Key == k {
			return &contract.Manifest{Revision: u.running, YAML: clip(o.YAML, maxBytes), Truncated: len(o.YAML) > maxBytes}, nil
		}
	}
	return nil, contract.Errorf(contract.CodeNotFound, "no object %s", k)
}

// redact returns an object's YAML, with a Secret reduced to its identity.
func redact(o SeedObject) string {
	if !o.Key.IsSecret() {
		return o.YAML
	}
	return fmt.Sprintf("apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\n  namespace: %s\n# data redacted: Secret values are never read\n", o.Key.Name, o.Key.Namespace)
}

// clip cuts s to max bytes.
func clip(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max]
}

// short is the first 12 characters of a commit.
func short(commit string) string {
	if len(commit) > 12 {
		return commit[:12]
	}
	return commit
}

// Execute runs one command; see contract.Engine for the refusal order.
func (e *Engine) Execute(ctx context.Context, c contract.Command) (contract.Receipt, error) {
	if err := ctx.Err(); err != nil {
		return contract.Receipt{}, err
	}
	if err := c.Validate(); err != nil {
		return contract.Receipt{}, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if r, ok := e.receipts[c.ID]; ok {
		r.Replayed = true
		return r, nil
	}
	capability := c.Action.Capability()
	if c.Action == contract.ActionSync && c.Commit != "" {
		if err := e.need(contract.CapRevisionPinning); err != nil {
			return contract.Receipt{}, err
		}
	}
	if err := e.need(capability); err != nil {
		return contract.Receipt{}, err
	}
	u, err := e.lookup(c.Unit)
	if err != nil {
		return contract.Receipt{}, err
	}
	if err := e.apply(u, c); err != nil {
		return contract.Receipt{}, err
	}
	r := contract.Receipt{CommandID: c.ID, Accepted: e.now(), Operation: u.op, AutoSyncPaused: !u.spec.Policy.AutoSync}
	e.receipts[c.ID] = r
	return r, nil
}

// apply checks the unit's state and starts or performs the command. Callers hold mu.
func (e *Engine) apply(u *unit, c contract.Command) error {
	switch c.Action {
	case contract.ActionRefresh, contract.ActionHardRefresh:
		return nil
	case contract.ActionSuspendAutoSync, contract.ActionResumeAutoSync:
		want := c.Action == contract.ActionResumeAutoSync
		if u.spec.Policy.AutoSync != want {
			u.spec.Policy.AutoSync = want
			kind := contract.ChangeAutoSyncPaused
			if want {
				kind = contract.ChangeAutoSyncResumed
			}
			e.emit(u, kind)
		}
		return nil
	case contract.ActionSleep, contract.ActionWake:
		if u.spec.Preview == nil {
			return contract.Errorf(contract.CodeInvalidArgument, "unit %s is not a preview", u.spec.Ref)
		}
		asleep := c.Action == contract.ActionSleep
		p := *u.spec.Preview
		p.Asleep = asleep
		u.spec.Preview = &p
		u.health, u.op = contract.HealthHealthy, contract.Operation{Phase: contract.OperationSucceeded, Action: c.Action, CommandID: c.ID}
		kind := contract.ChangeWoke
		if asleep {
			u.health, kind = contract.HealthAsleep, contract.ChangeSlept
		}
		e.emit(u, kind)
		return nil
	case contract.ActionTerminate:
		if u.op.Phase != contract.OperationRunning {
			return contract.Errorf(contract.CodeConflict, "no operation is running on %s", u.spec.Ref)
		}
		u.queued = nil
		finished := e.now()
		u.op = contract.Operation{Phase: contract.OperationFailed, Message: "terminated", Action: u.op.Action, StartedAt: u.op.StartedAt, FinishedAt: &finished, CommandID: u.op.CommandID}
		e.emit(u, contract.ChangeOperationStopped)
		return nil
	case contract.ActionSync, contract.ActionRestart, contract.ActionRollback:
		return e.start(u, c)
	}
	return nil
}

// start checks the unit's state and starts an operation that Converge finishes. Callers hold mu.
func (e *Engine) start(u *unit, c contract.Command) error {
	if u.op.Phase == contract.OperationRunning {
		return contract.Errorf(contract.CodeConflict, "an operation is already running on %s", u.spec.Ref)
	}
	if c.Action == contract.ActionSync && c.Commit != "" {
		if _, ok := u.commits[c.Commit]; !ok {
			return contract.Errorf(contract.CodeNotFound, "no revision %s", short(c.Commit))
		}
	}
	if c.Action == contract.ActionRollback {
		if u.findHistory(c.HistoryID) == nil {
			return contract.Errorf(contract.CodeNotFound, "no history entry %s", c.HistoryID)
		}
		if u.spec.Policy.AutoSync {
			return contract.Errorf(contract.CodeConflict, "auto-sync is on for %s; suspend auto-sync first, or the engine re-applies git over the rollback", u.spec.Ref)
		}
	}
	started := e.now()
	queued := c
	u.queued = &queued
	u.op = contract.Operation{Phase: contract.OperationRunning, Action: c.Action, StartedAt: &started, CommandID: c.ID}
	if c.Action == contract.ActionSync {
		e.emit(u, contract.ChangeSyncStarted)
	}
	return nil
}

// findHistory returns the entry with id, or nil.
func (u *unit) findHistory(id string) *entry {
	for i := range u.history {
		if u.history[i].id == id {
			return &u.history[i]
		}
	}
	return nil
}

// Converge finishes every started operation, in ref order, and emits its deltas.
func (e *Engine) Converge(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, ref := range e.refs() {
		u := e.units[ref]
		if u.queued == nil {
			continue
		}
		c := *u.queued
		u.queued = nil
		finished := e.now()
		changes := []contract.ChangeKind{}
		switch c.Action {
		case contract.ActionSync:
			target := c.Commit
			if target == "" {
				target = u.gitHead
			}
			changes = append(changes, contract.ChangeSyncFinished)
			if target != u.running {
				changes = append(changes, contract.ChangeRevisionChanged)
			}
			e.deploy(u, target, c.Requester, finished)
		case contract.ActionRollback:
			target := u.findHistory(c.HistoryID).commit
			changes = append(changes, contract.ChangeRolledBack, contract.ChangeRevisionChanged)
			e.deploy(u, target, c.Requester, finished)
		case contract.ActionRestart:
			changes = append(changes, contract.ChangeRestarted)
			u.health = contract.HealthHealthy
		case contract.ActionRefresh, contract.ActionHardRefresh, contract.ActionSuspendAutoSync, contract.ActionResumeAutoSync,
			contract.ActionTerminate, contract.ActionSleep, contract.ActionWake:
			// never queued: apply performs these at once
		}
		u.op = contract.Operation{Phase: contract.OperationSucceeded, Action: c.Action, StartedAt: u.op.StartedAt, FinishedAt: &finished, CommandID: c.ID}
		e.emit(u, changes...)
	}
	return nil
}

// deploy makes target the running commit and records a history entry and an event. Callers hold mu.
func (e *Engine) deploy(u *unit, target, requester string, at time.Time) {
	u.running = target
	id := strconv.Itoa(u.nextID)
	u.nextID++
	u.history = append(u.history, entry{id: id, commit: target, started: at, deployed: at, initiator: contract.Initiator{Requester: requester}})
	u.events = append(u.events, contract.Event{Time: at, Source: contract.EventFromEngine, Type: "normal", Reason: "SyncSucceeded", Message: "synced to " + short(target)})
}

// emit appends a delta for u to the log and wakes every watcher. Callers hold mu.
func (e *Engine) emit(u *unit, changes ...contract.ChangeKind) {
	snap := e.snapshot(u)
	e.log = append(e.log, contract.Delta{
		Cursor:   cursor(len(e.log) + 1),
		Unit:     u.spec.Ref,
		Changes:  changes,
		Snapshot: &snap,
		At:       e.now(),
	})
	close(e.changed)
	e.changed = make(chan struct{})
}

// cursor renders a log position.
func cursor(pos int) contract.Cursor { return contract.Cursor("fake:" + strconv.Itoa(pos)) }

// parseCursor reads a log position; ok is false for a cursor this engine did not mint or cannot reach.
func (e *Engine) parseCursor(c contract.Cursor) (int, bool) {
	s, found := strings.CutPrefix(string(c), "fake:")
	if !found {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 || n > len(e.log) {
		return 0, false
	}
	return n, true
}

// Watch streams deltas from the cursor; see contract.Engine.
func (e *Engine) Watch(ctx context.Context, from contract.Cursor) (<-chan contract.Delta, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := e.need(contract.CapWatch); err != nil {
		return nil, err
	}
	e.mu.Lock()
	var initial []contract.Delta
	pos := len(e.log)
	if from != "" {
		n, ok := e.parseCursor(from)
		if !ok {
			e.mu.Unlock()
			return nil, contract.Errorf(contract.CodeCursorExpired, "cannot resume from cursor %q; resync from a zero cursor", from)
		}
		pos = n
	} else {
		at := e.now()
		for _, ref := range e.refs() {
			snap := e.snapshot(e.units[ref])
			initial = append(initial, contract.Delta{Cursor: cursor(pos), Unit: ref, Changes: []contract.ChangeKind{contract.ChangeObserved}, Snapshot: &snap, At: at})
		}
	}
	e.mu.Unlock()

	out := make(chan contract.Delta, 64)
	go func() {
		defer close(out)
		send := func(d contract.Delta) bool {
			select {
			case out <- d:
				return true
			case <-ctx.Done():
				return false
			}
		}
		for _, d := range initial {
			if !send(d) {
				return
			}
		}
		for {
			e.mu.Lock()
			pending := append([]contract.Delta(nil), e.log[pos:]...)
			pos = len(e.log)
			wake := e.changed
			e.mu.Unlock()
			for _, d := range pending {
				if !send(d) {
					return
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-wake:
			}
		}
	}()
	return out, nil
}
