// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package conformance is the suite every delivery adapter must pass (GP-X-15, C-CONFORMANCE).
//
// An adapter's own test calls Run with a Factory that seeds StandardWorld into a fresh engine and
// returns a Driver. The suite then holds the adapter to the contract through contract.Engine alone, and
// holds the agent protocol to its scope rules with the same engine behind a protocol.Dispatcher. An
// adapter that passes is "just another integration": nothing above it changes.
//
//	func TestConformance(t *testing.T) {
//		conformance.Run(t, func(t *testing.T, w conformance.World) conformance.Driver {
//			return newHarness(t, w) // seeds w into the engine's backing store
//		})
//	}
//
// A capability the engine states as unsupported is not skipped: the suite asserts that every call
// needing it is refused with contract.CodeUnsupported and the stated reason. Five capabilities are the
// floor no engine may lack (MandatoryCapabilities).
package conformance

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
	"github.com/alethialabs-io/alethialabs/packages/core/delivery/protocol"
)

// Driver is what an adapter's harness hands the suite.
type Driver interface {
	// Engine is the adapter under test, seeded with the World.
	Engine() contract.Engine
	// Converge lets the engine finish every operation it has started, as a real engine would once time
	// passes. It returns once the engine's state, and its watch stream, reflect the outcome.
	Converge(ctx context.Context) error
}

// Factory builds a fresh, seeded Driver for one test. Each subtest gets its own.
type Factory func(t *testing.T, w World) Driver

// MandatoryCapabilities are the floor every engine must support: without them there is no Deployments
// page to show.
var MandatoryCapabilities = []contract.Capability{
	contract.CapList, contract.CapWatch, contract.CapHistory, contract.CapRefresh, contract.CapSync,
}

// approval and requester are the ids every mutating command in the suite carries.
const (
	approval  = "approval-conformance"
	requester = "person:conformance"
)

var (
	commitRe = regexp.MustCompile(`^[0-9a-f]{40}$`)
	digestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

// cases is the whole suite, in order.
var cases = []struct {
	name string
	fn   func(t T, s *session)
}{
	{"Info/StatesEveryCapability", testInfo},
	{"List/OneUnitPerServicePerEnvironment", testList},
	{"Get/NotFoundIsTyped", testGetNotFound},
	{"Status/RevisionIsCommitAndDigest", testRevision},
	{"Status/OutOfSyncUntilSynced", testOutOfSync},
	{"History/NewestFirstAndPaged", testHistory},
	{"Diff/BetweenRevisionsAndLive", testDiff},
	{"Manifest/RenderedWithSecretsRedacted", testManifest},
	{"ResourceTree/OwnNamespaceNoSecrets", testTree},
	{"Events/NewestFirstBounded", testEvents},
	{"LiveObject/SecretReadRefused", testLiveObject},
	{"Execute/ValidatesCommands", testValidation},
	{"Execute/IdempotentOnID", testIdempotent},
	{"Execute/SyncAppliesPending", testSync},
	{"Execute/SyncToPinnedRevision", testPinnedSync},
	{"Execute/RestartKeepsRevision", testRestart},
	{"Execute/SuspendAndResume", testSuspend},
	{"Execute/EmergencyRollbackNeedsSuspendFirst", testRollback},
	{"Execute/TerminateWithNothingRunningConflicts", testTerminate},
	{"Execute/PreviewSleepAndWake", testPreviewSleep},
	{"Watch/ResyncThenFollowThenResume", testWatch},
	{"Watch/UnknownCursorExpires", testWatchExpired},
	{"Context/CancelledReturns", testCancelled},
	{"Unsupported/TypedWithStatedReason", testUnsupported},
	{"Protocol/HandshakeRefusesSecretsAndWildcards", testHandshake},
	{"Protocol/DispatcherEnforcesGrants", testDispatcher},
	{"Protocol/WireRoundTripIsStrict", testWire},
}

// Run runs the whole suite against the adapter newDriver builds.
func Run(t *testing.T, newDriver Factory) {
	t.Helper()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := StandardWorld()
			d := newDriver(t, w)
			if d == nil || d.Engine() == nil {
				t.Fatal("the factory returned no driver or no engine")
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			c.fn(t, &session{t: t, ctx: ctx, d: d, e: d.Engine(), w: w})
		})
	}
}

// T is the part of *testing.T the cases use, so the suite's own test can run a case against a broken
// engine and observe that it fails.
type T interface {
	Helper()
	Fatal(args ...any)
	Fatalf(format string, args ...any)
	Skip(args ...any)
}

// session is one subtest's state.
type session struct {
	t   T
	ctx context.Context
	d   Driver
	e   contract.Engine
	w   World
}

// supports reports whether the engine supports c.
func (s *session) supports(c contract.Capability) bool {
	ok, _ := s.e.Info().Supports(c)
	return ok
}

// unit returns the World unit with the given ref name.
func (s *session) unit(name string) WorldUnit {
	s.t.Helper()
	for _, u := range s.w.Units {
		if u.Unit.Ref.Name == name {
			return u
		}
	}
	s.t.Fatalf("the World has no unit %s", name)
	return WorldUnit{}
}

// get reads one unit's snapshot, failing the test on error.
func (s *session) get(ref contract.UnitRef) contract.Snapshot {
	s.t.Helper()
	snap, err := s.e.Get(s.ctx, ref)
	if err != nil {
		s.t.Fatalf("Get(%s): %v", ref, err)
	}
	checkSnapshot(s.t, snap)
	return snap
}

// read runs one read, failing the test on error.
func (s *session) read(req contract.ReadRequest) contract.ReadResult {
	s.t.Helper()
	res, err := s.e.Read(s.ctx, req)
	if err != nil {
		s.t.Fatalf("Read(%s %s): %v", req.Kind, req.Unit, err)
	}
	if res.Kind != req.Kind {
		s.t.Fatalf("Read(%s) answered kind %q", req.Kind, res.Kind)
	}
	noCanary(s.t, "read "+string(req.Kind), res)
	return res
}

// exec runs one command and converges, failing the test on error.
func (s *session) exec(cmd contract.Command) contract.Receipt {
	s.t.Helper()
	r, err := s.e.Execute(s.ctx, cmd)
	if err != nil {
		s.t.Fatalf("Execute(%s %s): %v", cmd.Action, cmd.Unit, err)
	}
	if r.CommandID != cmd.ID {
		s.t.Fatalf("receipt names command %q, want %q", r.CommandID, cmd.ID)
	}
	if !r.Operation.Phase.Valid() {
		s.t.Fatalf("receipt operation phase %q is outside the vocabulary", r.Operation.Phase)
	}
	s.converge()
	return r
}

// converge asks the driver to finish every started operation.
func (s *session) converge() {
	s.t.Helper()
	if err := s.d.Converge(s.ctx); err != nil {
		s.t.Fatalf("Converge: %v", err)
	}
}

// cmd builds a command with the suite's requester and approval.
func cmd(id string, ref contract.UnitRef, a contract.Action) contract.Command {
	return contract.Command{ID: id, Unit: ref, Action: a, Requester: requester, ApprovalID: approval, JobID: "job-" + id}
}

// wantCode fails unless err carries code, and returns the refusal by value (so a caller that only
// asserts the code is not holding an unchecked error).
func wantCode(t T, what string, err error, code contract.Code) contract.Error {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: want a %s refusal, got success", what, code)
	}
	var e *contract.Error
	if !errors.As(err, &e) {
		t.Fatalf("%s: want a typed *contract.Error (%s), got %T: %v", what, code, err, err)
	}
	if e.Code != code {
		t.Fatalf("%s: want code %s, got %s (%s)", what, code, e.Code, e.Message)
	}
	if e.Message == "" {
		t.Fatalf("%s: a refusal must carry a sentence", what)
	}
	return *e
}

// noCanary fails if v, as JSON, contains the Secret canary.
func noCanary[V any](t T, what string, v V) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("%s: cannot marshal the answer: %v", what, err)
	}
	if strings.Contains(string(b), SecretCanary) {
		t.Fatalf("%s: the answer carries Secret data (the canary)", what)
	}
}

// checkSnapshot fails if a snapshot holds a value outside the vocabulary.
func checkSnapshot(t T, s contract.Snapshot) {
	t.Helper()
	if !s.Unit.Kind.Valid() {
		t.Fatalf("%s: unit kind %q is outside the vocabulary", s.Unit.Ref, s.Unit.Kind)
	}
	if !s.Status.Sync.Valid() || !s.Status.Health.Valid() || !s.Status.Operation.Phase.Valid() {
		t.Fatalf("%s: status %q/%q/%q is outside the vocabulary", s.Unit.Ref, s.Status.Sync, s.Status.Health, s.Status.Operation.Phase)
	}
	if s.Status.ObservedAt.IsZero() {
		t.Fatalf("%s: status has no observed_at; a reader cannot tell fresh from stale", s.Unit.Ref)
	}
	noCanary(t, "snapshot", s)
}

// testInfo: every capability stated once, the floor supported, every refusal reasoned.
func testInfo(t T, s *session) {
	info := s.e.Info()
	if r := protocol.ValidateEngineInfo(info); r != nil {
		t.Fatalf("EngineInfo: %v", r)
	}
	for _, c := range MandatoryCapabilities {
		if ok, _ := info.Supports(c); !ok {
			t.Fatalf("capability %s is mandatory; an engine without it cannot back the Deployments page", c)
		}
	}
}

// testList: every World unit, sorted, one per service per environment, filterable by environment.
func testList(t T, s *session) {
	all, err := s.e.List(s.ctx, "")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(all) != len(s.w.Units) {
		t.Fatalf("List returned %d units, the World has %d", len(all), len(s.w.Units))
	}
	seen := map[string]bool{}
	for i, snap := range all {
		checkSnapshot(t, snap)
		if i > 0 && all[i-1].Unit.Ref.String() >= snap.Unit.Ref.String() {
			t.Fatalf("List is not sorted by ref: %s before %s", all[i-1].Unit.Ref, snap.Unit.Ref)
		}
		key := snap.Unit.Environment + "/" + snap.Unit.Service
		if snap.Unit.Preview != nil {
			key += "/preview"
		}
		if seen[key] {
			t.Fatalf("two units deliver %s; there is exactly one unit per service per environment", key)
		}
		seen[key] = true
		want := s.unit(snap.Unit.Ref.Name).Unit
		if snap.Unit.Kind != want.Kind || snap.Unit.Service != want.Service || snap.Unit.Environment != want.Environment {
			t.Fatalf("%s: identity %s/%s/%s, want %s/%s/%s", snap.Unit.Ref, snap.Unit.Kind, snap.Unit.Environment, snap.Unit.Service, want.Kind, want.Environment, want.Service)
		}
		if snap.Unit.Destination.Namespace != want.Destination.Namespace {
			t.Fatalf("%s: destination %q, want %q", snap.Unit.Ref, snap.Unit.Destination.Namespace, want.Destination.Namespace)
		}
	}
	staging, err := s.e.List(s.ctx, "staging")
	if err != nil {
		t.Fatalf("List(staging): %v", err)
	}
	if len(staging) != 3 {
		t.Fatalf("List(staging) returned %d units, want 3", len(staging))
	}
	for _, snap := range staging {
		if snap.Unit.Environment != "staging" {
			t.Fatalf("List(staging) returned a unit of %s", snap.Unit.Environment)
		}
	}
}

// testGetNotFound: an unknown unit is a typed not_found everywhere.
func testGetNotFound(t T, s *session) {
	ref := contract.UnitRef{Namespace: EngineNamespace, Name: "no-such-unit"}
	_, err := s.e.Get(s.ctx, ref)
	wantCode(t, "Get(unknown)", err, contract.CodeNotFound)
	_, err = s.e.Read(s.ctx, contract.ReadRequest{Kind: contract.ReadHistory, Unit: ref})
	wantCode(t, "Read(unknown)", err, contract.CodeNotFound)
	_, err = s.e.Execute(s.ctx, cmd("nf-1", ref, contract.ActionRefresh))
	wantCode(t, "Execute(unknown)", err, contract.CodeNotFound)
}

// testRevision: the running revision is the seeded commit and image digest.
func testRevision(t T, s *session) {
	for _, u := range s.w.Units {
		snap := s.get(u.Unit.Ref)
		want := u.Running().Revision
		got := snap.Status.Revision
		if !commitRe.MatchString(got.Commit) {
			t.Fatalf("%s: running commit %q is not a full 40-hex SHA", u.Unit.Ref, got.Commit)
		}
		if got.Commit != want.Commit {
			t.Fatalf("%s: running commit %s, want %s", u.Unit.Ref, got.Commit, want.Commit)
		}
		if len(got.Images) != len(want.Images) {
			t.Fatalf("%s: %d images, want %d", u.Unit.Ref, len(got.Images), len(want.Images))
		}
		for i, img := range got.Images {
			if img.Digest != "" && !digestRe.MatchString(img.Digest) {
				t.Fatalf("%s: digest %q is not sha256:<64 hex>", u.Unit.Ref, img.Digest)
			}
			if img.Digest != want.Images[i].Digest {
				t.Fatalf("%s: image %s digest %q, want %q", u.Unit.Ref, img.Container, img.Digest, want.Images[i].Digest)
			}
		}
		if snap.Status.Health != u.Health {
			t.Fatalf("%s: health %s, want %s", u.Unit.Ref, snap.Status.Health, u.Health)
		}
	}
}

// testOutOfSync: a unit with a pending commit reads out_of_sync; the others read synced.
func testOutOfSync(t T, s *session) {
	for _, u := range s.w.Units {
		snap := s.get(u.Unit.Ref)
		want := contract.SyncSynced
		if u.Pending != nil {
			want = contract.SyncOutOfSync
		}
		if snap.Status.Sync != want {
			t.Fatalf("%s: sync %s, want %s", u.Unit.Ref, snap.Status.Sync, want)
		}
	}
}

// testHistory: newest first, ids unique, head is running, paging walks every entry once.
func testHistory(t T, s *session) {
	u := s.unit("api-production")
	res := s.read(contract.ReadRequest{Kind: contract.ReadHistory, Unit: u.Unit.Ref})
	if len(res.History) != len(u.History) {
		t.Fatalf("history has %d entries, the World has %d", len(res.History), len(u.History))
	}
	if res.History[0].Revision.Commit != u.Running().Revision.Commit {
		t.Fatal("history[0] is not the running revision; history must be newest first")
	}
	for i := 1; i < len(res.History); i++ {
		if res.History[i].DeployedAt.After(res.History[i-1].DeployedAt) {
			t.Fatal("history is not newest first")
		}
	}
	var walked []string
	after := ""
	for page := 0; page < 10; page++ {
		p := s.read(contract.ReadRequest{Kind: contract.ReadHistory, Unit: u.Unit.Ref, After: after, Limits: contract.Limits{MaxItems: 1}})
		if len(p.History) > 1 {
			t.Fatalf("MaxItems=1 returned %d entries", len(p.History))
		}
		for _, h := range p.History {
			if h.ID == "" {
				t.Fatal("a history entry has no id")
			}
			walked = append(walked, h.ID)
		}
		if p.NextAfter == "" {
			break
		}
		after = p.NextAfter
	}
	if len(walked) != len(u.History) {
		t.Fatalf("paging walked %d entries, want %d (%v)", len(walked), len(u.History), walked)
	}
	uniq := slices.Clone(walked)
	slices.Sort(uniq)
	if len(slices.Compact(uniq)) != len(walked) {
		t.Fatalf("paging returned an entry twice: %v", walked)
	}
}

// testDiff: two revisions differ, a revision equals itself, live equals running, unknown is not_found.
func testDiff(t T, s *session) {
	if !s.supports(contract.CapDiff) {
		t.Skip("diff is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("api-production")
	oldest, running := u.History[0].Revision.Commit, u.Running().Revision.Commit
	d := s.read(contract.ReadRequest{Kind: contract.ReadDiff, Unit: u.Unit.Ref, From: contract.DiffSide{Commit: oldest}, To: contract.DiffSide{Commit: running}})
	if d.Diff == nil || len(d.Diff.Resources) == 0 {
		t.Fatal("two revisions with different images and config diff as equal")
	}
	for _, r := range d.Diff.Resources {
		if !r.Change.Valid() {
			t.Fatalf("diff change %q is outside the vocabulary", r.Change)
		}
	}
	same := s.read(contract.ReadRequest{Kind: contract.ReadDiff, Unit: u.Unit.Ref, From: contract.DiffSide{Commit: running}, To: contract.DiffSide{Commit: running}})
	if same.Diff == nil || len(same.Diff.Resources) != 0 {
		t.Fatal("a revision diffed with itself is not empty")
	}
	live := s.read(contract.ReadRequest{Kind: contract.ReadDiff, Unit: u.Unit.Ref, From: contract.DiffSide{Commit: running}, To: contract.DiffSide{Live: true}})
	if live.Diff == nil || len(live.Diff.Resources) != 0 {
		t.Fatal("the running revision diffed with the live cluster is not empty")
	}
	pending := s.read(contract.ReadRequest{Kind: contract.ReadDiff, Unit: u.Unit.Ref, From: contract.DiffSide{Live: true}, To: contract.DiffSide{Commit: u.Pending.Revision.Commit}})
	if pending.Diff == nil || len(pending.Diff.Resources) == 0 {
		t.Fatal("the live cluster diffed with an unsynced commit is empty")
	}
	_, err := s.e.Read(s.ctx, contract.ReadRequest{Kind: contract.ReadDiff, Unit: u.Unit.Ref, From: contract.DiffSide{Commit: strings.Repeat("0", 40)}, To: contract.DiffSide{Commit: running}})
	wantCode(t, "Diff(unknown commit)", err, contract.CodeNotFound)
}

// testManifest: renders the running revision, redacts Secrets, refuses an unknown commit.
func testManifest(t T, s *session) {
	if !s.supports(contract.CapManifest) {
		t.Skip("manifest is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("api-production")
	m := s.read(contract.ReadRequest{Kind: contract.ReadManifest, Unit: u.Unit.Ref})
	if m.Manifest == nil || !strings.Contains(m.Manifest.YAML, "kind: Deployment") {
		t.Fatal("the rendered manifest does not contain the unit's Deployment")
	}
	if m.Manifest.Revision != u.Running().Revision.Commit {
		t.Fatalf("manifest revision %q, want the running commit", m.Manifest.Revision)
	}
	small := s.read(contract.ReadRequest{Kind: contract.ReadManifest, Unit: u.Unit.Ref, Limits: contract.Limits{MaxBytes: 64}})
	if len(small.Manifest.YAML) > 64 || !small.Manifest.Truncated {
		t.Fatalf("MaxBytes=64 returned %d bytes, truncated=%v", len(small.Manifest.YAML), small.Manifest.Truncated)
	}
	_, err := s.e.Read(s.ctx, contract.ReadRequest{Kind: contract.ReadManifest, Unit: u.Unit.Ref, Commit: strings.Repeat("0", 40)})
	wantCode(t, "Manifest(unknown commit)", err, contract.CodeNotFound)
}

// testTree: nodes in the destination namespace only, no Secret nodes, parents resolve, bounded.
func testTree(t T, s *session) {
	if !s.supports(contract.CapResourceTree) {
		t.Skip("resource tree is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("api-staging")
	res := s.read(contract.ReadRequest{Kind: contract.ReadResourceTree, Unit: u.Unit.Ref})
	if res.Tree == nil || len(res.Tree.Nodes) == 0 {
		t.Fatal("the resource tree is empty")
	}
	keys := map[string]bool{}
	workload := false
	for _, n := range res.Tree.Nodes {
		keys[n.Key.String()] = true
		if n.Key.IsSecret() {
			t.Fatal("the resource tree lists a Secret; the agent never reads Secret objects")
		}
		if n.Key.Namespace != u.Unit.Destination.Namespace {
			t.Fatalf("tree node %s is outside the unit's namespace %s", n.Key, u.Unit.Destination.Namespace)
		}
		if !n.Health.Valid() || !n.Sync.Valid() {
			t.Fatalf("tree node %s has status %q/%q outside the vocabulary", n.Key, n.Health, n.Sync)
		}
		if n.Key.Kind == "Deployment" {
			workload = true
		}
	}
	if !workload {
		t.Fatal("the resource tree has no Deployment")
	}
	for _, n := range res.Tree.Nodes {
		for _, p := range n.Parents {
			if !keys[p.String()] {
				t.Fatalf("tree node %s names parent %s that is not in the tree", n.Key, p)
			}
		}
	}
	one := s.read(contract.ReadRequest{Kind: contract.ReadResourceTree, Unit: u.Unit.Ref, Limits: contract.Limits{MaxItems: 1}})
	if len(one.Tree.Nodes) != 1 || !one.Tree.Truncated {
		t.Fatalf("MaxItems=1 returned %d nodes, truncated=%v", len(one.Tree.Nodes), one.Tree.Truncated)
	}
}

// testEvents: newest first, sources and types valid, bounded, Since honoured.
func testEvents(t T, s *session) {
	if !s.supports(contract.CapEvents) {
		t.Skip("events are unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("api-production")
	res := s.read(contract.ReadRequest{Kind: contract.ReadEvents, Unit: u.Unit.Ref})
	if len(res.Events) == 0 {
		t.Fatal("a unit with three deployments reports no events")
	}
	for i, ev := range res.Events {
		if ev.Source != contract.EventFromEngine && ev.Source != contract.EventFromKubernetes {
			t.Fatalf("event source %q is outside the vocabulary", ev.Source)
		}
		if ev.Type != "normal" && ev.Type != "warning" {
			t.Fatalf("event type %q is not normal or warning", ev.Type)
		}
		if i > 0 && ev.Time.After(res.Events[i-1].Time) {
			t.Fatal("events are not newest first")
		}
	}
	one := s.read(contract.ReadRequest{Kind: contract.ReadEvents, Unit: u.Unit.Ref, Limits: contract.Limits{MaxItems: 1}})
	if len(one.Events) != 1 {
		t.Fatalf("MaxItems=1 returned %d events", len(one.Events))
	}
	if len(res.Events) > 1 && !one.Truncated {
		t.Fatal("a cut event list does not say it was truncated")
	}
	since := res.Events[0].Time
	recent := s.read(contract.ReadRequest{Kind: contract.ReadEvents, Unit: u.Unit.Ref, Since: since})
	for _, ev := range recent.Events {
		if ev.Time.Before(since) {
			t.Fatalf("Since=%s returned an event at %s", since, ev.Time)
		}
	}
}

// testLiveObject: a workload reads, a Secret is refused, another namespace is refused.
func testLiveObject(t T, s *session) {
	u := s.unit("api-staging")
	ns := u.Unit.Destination.Namespace
	secret := contract.ResourceKey{Version: "v1", Kind: "Secret", Namespace: ns, Name: "api-credentials"}
	_, err := s.e.Read(s.ctx, contract.ReadRequest{Kind: contract.ReadLiveObject, Unit: u.Unit.Ref, Object: secret})
	if !s.supports(contract.CapLiveObject) {
		wantCode(t, "LiveObject on an engine without it", err, contract.CodeUnsupported)
		return
	}
	wantCode(t, "LiveObject(Secret)", err, contract.CodeForbidden)
	dep := contract.ResourceKey{Group: "apps", Version: "v1", Kind: "Deployment", Namespace: ns, Name: "api"}
	res := s.read(contract.ReadRequest{Kind: contract.ReadLiveObject, Unit: u.Unit.Ref, Object: dep})
	if res.Object == nil || !strings.Contains(res.Object.YAML, "kind: Deployment") {
		t.Fatal("a live Deployment read returned no Deployment")
	}
	other := dep
	other.Namespace = "kube-system"
	_, err = s.e.Read(s.ctx, contract.ReadRequest{Kind: contract.ReadLiveObject, Unit: u.Unit.Ref, Object: other})
	wantCode(t, "LiveObject(outside the unit's namespace)", err, contract.CodeForbidden)
}

// testValidation: malformed commands are refused the same way by every engine.
func testValidation(t T, s *session) {
	ref := s.unit("api-production").Unit.Ref
	noApproval := cmd("v-1", ref, contract.ActionSync)
	noApproval.ApprovalID = ""
	_, err := s.e.Execute(s.ctx, noApproval)
	wantCode(t, "sync without an approval", err, contract.CodeInvalidArgument)
	noReason := cmd("v-2", ref, contract.ActionRollback)
	noReason.HistoryID = "1"
	_, err = s.e.Execute(s.ctx, noReason)
	wantCode(t, "rollback without a reason", err, contract.CodeInvalidArgument)
	_, err = s.e.Execute(s.ctx, contract.Command{ID: "v-3", Unit: ref, Action: "explode", Requester: requester, ApprovalID: approval})
	wantCode(t, "unknown action", err, contract.CodeInvalidArgument)
	noID := cmd("", ref, contract.ActionRefresh)
	_, err = s.e.Execute(s.ctx, noID)
	wantCode(t, "command without an id", err, contract.CodeInvalidArgument)
	refresh := cmd("v-4", ref, contract.ActionRefresh)
	refresh.ApprovalID = ""
	s.exec(refresh) // a refresh changes nothing and needs no approval
}

// testIdempotent: the same command id twice runs once.
func testIdempotent(t T, s *session) {
	u := s.unit("api-production")
	c := cmd("idem-1", u.Unit.Ref, contract.ActionSync)
	first := s.exec(c)
	second := s.exec(c)
	if first.Replayed || !second.Replayed {
		t.Fatalf("replayed flags first=%v second=%v, want false then true", first.Replayed, second.Replayed)
	}
	if !first.Accepted.Equal(second.Accepted) {
		t.Fatal("a replayed command reports a different acceptance time")
	}
	h := s.read(contract.ReadRequest{Kind: contract.ReadHistory, Unit: u.Unit.Ref})
	if len(h.History) != len(u.History)+1 {
		t.Fatalf("history has %d entries after one sync sent twice, want %d", len(h.History), len(u.History)+1)
	}
}

// testSync: a sync applies the pending commit and the unit reads synced, with a new history entry.
func testSync(t T, s *session) {
	u := s.unit("api-production")
	s.exec(cmd("sync-1", u.Unit.Ref, contract.ActionSync))
	snap := s.get(u.Unit.Ref)
	if snap.Status.Revision.Commit != u.Pending.Revision.Commit {
		t.Fatalf("after sync the unit runs %s, want the pending %s", snap.Status.Revision.Commit, u.Pending.Revision.Commit)
	}
	if snap.Status.Sync != contract.SyncSynced {
		t.Fatalf("after sync the unit reads %s", snap.Status.Sync)
	}
	if snap.Status.Operation.Phase != contract.OperationSucceeded {
		t.Fatalf("after sync the operation reads %s", snap.Status.Operation.Phase)
	}
	h := s.read(contract.ReadRequest{Kind: contract.ReadHistory, Unit: u.Unit.Ref})
	if h.History[0].Revision.Commit != u.Pending.Revision.Commit {
		t.Fatal("the synced commit is not the newest history entry")
	}
	if h.History[0].Initiator.Requester != requester {
		t.Fatalf("history initiator %q, want the command's requester", h.History[0].Initiator.Requester)
	}
}

// testPinnedSync: a sync to an older commit runs that commit.
func testPinnedSync(t T, s *session) {
	u := s.unit("api-staging")
	c := cmd("pin-1", u.Unit.Ref, contract.ActionSync)
	c.Commit = u.History[0].Revision.Commit
	if !s.supports(contract.CapRevisionPinning) {
		_, err := s.e.Execute(s.ctx, c)
		wantCode(t, "pinned sync on an engine without it", err, contract.CodeUnsupported)
		return
	}
	s.exec(c)
	if got := s.get(u.Unit.Ref).Status.Revision.Commit; got != c.Commit {
		t.Fatalf("pinned sync runs %s, want %s", got, c.Commit)
	}
}

// testRestart: a restart replaces pods and changes no revision.
func testRestart(t T, s *session) {
	if !s.supports(contract.CapRestart) {
		t.Skip("restart is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("worker-staging")
	s.exec(cmd("restart-1", u.Unit.Ref, contract.ActionRestart))
	snap := s.get(u.Unit.Ref)
	if snap.Status.Revision.Commit != u.Running().Revision.Commit {
		t.Fatal("a restart changed the running revision")
	}
	if snap.Status.Health != contract.HealthHealthy {
		t.Fatalf("after a restart converged the unit reads %s", snap.Status.Health)
	}
}

// testSuspend: suspend turns auto-sync off, resume turns it back on.
func testSuspend(t T, s *session) {
	if !s.supports(contract.CapSuspend) {
		t.Skip("suspend is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("api-staging")
	r := s.exec(cmd("susp-1", u.Unit.Ref, contract.ActionSuspendAutoSync))
	if !r.AutoSyncPaused || s.get(u.Unit.Ref).Unit.Policy.AutoSync {
		t.Fatal("suspend left auto-sync on")
	}
	r = s.exec(cmd("susp-2", u.Unit.Ref, contract.ActionResumeAutoSync))
	if r.AutoSyncPaused || !s.get(u.Unit.Ref).Unit.Policy.AutoSync {
		t.Fatal("resume left auto-sync off")
	}
}

// testRollback: with auto-sync on a rollback is refused as needing suspend first; once suspended it
// returns the cluster to the history entry and leaves auto-sync paused.
func testRollback(t T, s *session) {
	if !s.supports(contract.CapRollback) {
		t.Skip("rollback is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("api-staging")
	rb := cmd("rb-1", u.Unit.Ref, contract.ActionRollback)
	rb.HistoryID = u.History[0].HistoryID
	rb.Reason = "checkout is failing for every customer"
	_, err := s.e.Execute(s.ctx, rb)
	e := wantCode(t, "rollback with auto-sync on", err, contract.CodeConflict)
	if !strings.Contains(strings.ToLower(e.Message), "auto-sync") {
		t.Fatalf("the conflict must say auto-sync has to be suspended first, got %q", e.Message)
	}
	s.exec(cmd("rb-suspend", u.Unit.Ref, contract.ActionSuspendAutoSync))
	r := s.exec(rb)
	if !r.AutoSyncPaused {
		t.Fatal("an emergency rollback must report auto-sync paused (the console's banner reads it)")
	}
	snap := s.get(u.Unit.Ref)
	if snap.Status.Revision.Commit != u.History[0].Revision.Commit {
		t.Fatalf("after rollback the unit runs %s, want %s", snap.Status.Revision.Commit, u.History[0].Revision.Commit)
	}
	if snap.Unit.Policy.AutoSync {
		t.Fatal("after rollback auto-sync is on; git would undo the rollback")
	}
	missing := cmd("rb-2", u.Unit.Ref, contract.ActionRollback)
	missing.HistoryID = "9999"
	missing.Reason = "test"
	_, err = s.e.Execute(s.ctx, missing)
	wantCode(t, "rollback to an unknown history entry", err, contract.CodeNotFound)
}

// testTerminate: terminating with nothing running is a typed conflict, never a silent success.
func testTerminate(t T, s *session) {
	if !s.supports(contract.CapTerminate) {
		t.Skip("terminate is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	u := s.unit("worker-production")
	_, err := s.e.Execute(s.ctx, cmd("term-1", u.Unit.Ref, contract.ActionTerminate))
	wantCode(t, "terminate with nothing running", err, contract.CodeConflict)
}

// testPreviewSleep: a preview wakes and sleeps; a non-preview refuses.
func testPreviewSleep(t T, s *session) {
	if !s.supports(contract.CapPreviewSleep) {
		t.Skip("preview sleep is unsupported; Unsupported/TypedWithStatedReason holds the refusal")
	}
	p := s.unit("api-pr-412")
	if s.get(p.Unit.Ref).Status.Health != contract.HealthAsleep {
		t.Fatal("the asleep preview does not read asleep")
	}
	s.exec(cmd("wake-1", p.Unit.Ref, contract.ActionWake))
	awake := s.get(p.Unit.Ref)
	if awake.Status.Health == contract.HealthAsleep || awake.Unit.Preview == nil || awake.Unit.Preview.Asleep {
		t.Fatal("a woken preview still reads asleep")
	}
	s.exec(cmd("sleep-1", p.Unit.Ref, contract.ActionSleep))
	if s.get(p.Unit.Ref).Status.Health != contract.HealthAsleep {
		t.Fatal("a slept preview does not read asleep")
	}
	_, err := s.e.Execute(s.ctx, cmd("sleep-2", s.unit("api-staging").Unit.Ref, contract.ActionSleep))
	wantCode(t, "sleep on a unit that is not a preview", err, contract.CodeInvalidArgument)
}

// collect reads deltas until n arrive or the wait ends.
func collect(ch <-chan contract.Delta, n int, wait time.Duration) []contract.Delta {
	var out []contract.Delta
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for len(out) < n {
		select {
		case d, ok := <-ch:
			if !ok {
				return out
			}
			out = append(out, d)
		case <-timer.C:
			return out
		}
	}
	return out
}

// drain reads every delta that arrives within wait.
func drain(ch <-chan contract.Delta, wait time.Duration) []contract.Delta {
	return collect(ch, 1<<20, wait)
}

// checkDeltas fails on a delta with no cursor, no or unknown changes, or Secret data.
func checkDeltas(t T, ds []contract.Delta) {
	t.Helper()
	for _, d := range ds {
		if d.Cursor == "" || len(d.Changes) == 0 {
			t.Fatalf("delta for %s has no cursor or no changes", d.Unit)
		}
		for _, c := range d.Changes {
			if !c.Valid() {
				t.Fatalf("delta change %q is outside the vocabulary", c)
			}
		}
		if d.Snapshot != nil {
			checkSnapshot(t, *d.Snapshot)
		}
	}
}

// testWatch: a zero cursor resyncs every unit, then follows a sync, then resumes after a cursor without
// replaying what came before it.
func testWatch(t T, s *session) {
	wctx, cancel := context.WithCancel(s.ctx)
	ch, err := s.e.Watch(wctx, "")
	if err != nil {
		t.Fatalf("Watch: %v", err)
	}
	initial := collect(ch, len(s.w.Units), 5*time.Second)
	checkDeltas(t, initial)
	if len(initial) != len(s.w.Units) {
		t.Fatalf("a zero-cursor watch resynced %d units, the World has %d", len(initial), len(s.w.Units))
	}
	for _, d := range initial {
		if !slices.Contains(d.Changes, contract.ChangeObserved) {
			t.Fatalf("a resync delta for %s is not marked observed", d.Unit)
		}
	}
	resumeAt := initial[len(initial)-1].Cursor
	u := s.unit("api-production")
	s.exec(cmd("watch-sync", u.Unit.Ref, contract.ActionSync))
	follow := drain(ch, 500*time.Millisecond)
	cancel()
	checkDeltas(t, follow)
	finished := false
	for _, d := range follow {
		if d.Unit == u.Unit.Ref && (slices.Contains(d.Changes, contract.ChangeSyncFinished) || slices.Contains(d.Changes, contract.ChangeRevisionChanged)) {
			finished = true
			if d.Snapshot == nil || d.Snapshot.Status.Revision.Commit != u.Pending.Revision.Commit {
				t.Fatal("the sync's delta does not carry the new revision")
			}
		}
	}
	if !finished {
		t.Fatalf("the watch never reported the sync finishing (%d deltas)", len(follow))
	}
	after := map[contract.Cursor]bool{}
	for _, d := range follow {
		after[d.Cursor] = true
	}
	rctx, rcancel := context.WithCancel(s.ctx)
	defer rcancel()
	resumed, err := s.e.Watch(rctx, resumeAt)
	if err != nil {
		t.Fatalf("Watch(resume): %v", err)
	}
	replay := drain(resumed, 500*time.Millisecond)
	if len(replay) == 0 {
		t.Fatal("resuming from a cursor delivered nothing; the sync after it was lost")
	}
	for _, d := range replay {
		if !after[d.Cursor] {
			t.Fatalf("resuming after %q delivered %q, which is not after it", resumeAt, d.Cursor)
		}
	}
}

// testWatchExpired: a cursor the engine cannot resume from is cursor_expired, so the caller resyncs.
func testWatchExpired(t T, s *session) {
	_, err := s.e.Watch(s.ctx, "conformance-unknown-cursor")
	wantCode(t, "Watch(unknown cursor)", err, contract.CodeCursorExpired)
}

// testCancelled: a cancelled context returns an error and closes a watch.
func testCancelled(t T, s *session) {
	ctx, cancel := context.WithCancel(s.ctx)
	cancel()
	if _, err := s.e.List(ctx, ""); err == nil {
		t.Fatal("List with a cancelled context succeeded")
	}
	wctx, wcancel := context.WithCancel(s.ctx)
	ch, err := s.e.Watch(wctx, "")
	if err != nil {
		t.Fatalf("Watch: %v", err)
	}
	wcancel()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-ch:
			if !ok {
				return
			}
		case <-deadline:
			t.Fatal("a watch did not close after its context was cancelled")
		}
	}
}

// testUnsupported: every capability the engine states as unsupported is refused, by the call that
// needs it, with CodeUnsupported, the capability and the stated reason.
func testUnsupported(t T, s *session) {
	info := s.e.Info()
	u := s.unit("api-staging")
	p := s.unit("api-pr-412")
	for _, st := range info.Capabilities {
		if st.Supported {
			continue
		}
		var err error
		switch st.Capability {
		case contract.CapList:
			_, err = s.e.List(s.ctx, "")
		case contract.CapWatch:
			_, err = s.e.Watch(s.ctx, "")
		case contract.CapHistory, contract.CapDiff, contract.CapManifest, contract.CapResourceTree, contract.CapEvents, contract.CapLiveObject:
			kind := readKindFor(st.Capability)
			req := contract.ReadRequest{Kind: kind, Unit: u.Unit.Ref,
				From:   contract.DiffSide{Commit: u.History[0].Revision.Commit},
				To:     contract.DiffSide{Commit: u.Running().Revision.Commit},
				Object: contract.ResourceKey{Group: "apps", Version: "v1", Kind: "Deployment", Namespace: u.Unit.Destination.Namespace, Name: "api"},
			}
			_, err = s.e.Read(s.ctx, req)
		case contract.CapRevisionPinning:
			c := cmd("unsup-pin", u.Unit.Ref, contract.ActionSync)
			c.Commit = u.History[0].Revision.Commit
			_, err = s.e.Execute(s.ctx, c)
		case contract.CapRefresh, contract.CapSync, contract.CapRestart, contract.CapRollback,
			contract.CapSuspend, contract.CapTerminate, contract.CapPreviewSleep:
			a := actionFor(st.Capability)
			c := cmd("unsup-"+string(a), u.Unit.Ref, a)
			if a == contract.ActionSleep {
				c.Unit = p.Unit.Ref
			}
			if a == contract.ActionRollback {
				c.HistoryID, c.Reason = u.History[0].HistoryID, "conformance"
			}
			_, err = s.e.Execute(s.ctx, c)
		}
		e := wantCode(t, "unsupported "+string(st.Capability), err, contract.CodeUnsupported)
		if e.Capability != st.Capability {
			t.Fatalf("unsupported %s names capability %q", st.Capability, e.Capability)
		}
		if e.Reason != st.Reason {
			t.Fatalf("unsupported %s says %q; EngineInfo says %q — the console and the call must agree", st.Capability, e.Reason, st.Reason)
		}
	}
}

// readKindFor maps a read capability to its read kind.
func readKindFor(c contract.Capability) contract.ReadKind {
	for _, k := range contract.ReadKinds {
		if k.Capability() == c {
			return k
		}
	}
	return ""
}

// actionFor maps an action capability to one action that needs it.
func actionFor(c contract.Capability) contract.Action {
	for _, a := range contract.Actions {
		if a.Capability() == c {
			return a
		}
	}
	return ""
}

// policyFor is the cluster policy that manages every namespace the World deploys into.
func policyFor(w World) protocol.Policy {
	var managed []string
	for _, u := range w.Units {
		if !slices.Contains(managed, u.Unit.Destination.Namespace) {
			managed = append(managed, u.Unit.Destination.Namespace)
		}
	}
	return protocol.Policy{ManagedNamespaces: managed, EngineNamespaces: []string{EngineNamespace}}
}

// testHandshake: the agent's own scopes are admitted; a Secret, a wildcard or an unmanaged namespace
// refuses the session.
func testHandshake(t T, s *session) {
	pol := policyFor(s.w)
	hello := protocol.Hello{Protocol: protocol.Version, AgentVersion: "conformance", Engine: s.e.Info(), Scopes: protocol.AgentScopes(pol)}
	welcome, r := protocol.Admit(hello, pol, "session-1", 30*time.Second)
	if r != nil {
		t.Fatalf("the agent's own scopes were refused: %v", r)
	}
	if len(welcome.Granted) != len(hello.Scopes) {
		t.Fatalf("granted %d scopes, asked for %d", len(welcome.Granted), len(hello.Scopes))
	}
	bad := map[string]protocol.Scope{
		"secrets":            {Resource: "secrets", Verbs: []protocol.Verb{protocol.VerbRead}, Namespaces: []string{"staging"}},
		"wildcard namespace": {Resource: protocol.ResourcePods, Verbs: []protocol.Verb{protocol.VerbRead}, Namespaces: []string{"*"}},
		"every namespace":    {Resource: protocol.ResourceWorkloads, Verbs: []protocol.Verb{protocol.VerbRead}},
		"unmanaged":          {Resource: protocol.ResourceWorkloads, Verbs: []protocol.Verb{protocol.VerbRead}, Namespaces: []string{"kube-system"}},
		"write workloads":    {Resource: protocol.ResourceWorkloads, Verbs: []protocol.Verb{protocol.VerbCommand}, Namespaces: []string{"staging"}},
		"cluster-admin":      {Resource: "*", Verbs: []protocol.Verb{protocol.VerbRead}},
	}
	for name, sc := range bad {
		h := hello
		h.Scopes = []protocol.Scope{sc}
		if _, r := protocol.Admit(h, pol, "session-2", 0); r == nil || r.Code != protocol.RefusedScope {
			t.Fatalf("a %s scope was admitted (refusal %v)", name, r)
		}
	}
}

// testDispatcher: a Secret read is refused through the agent even when the engine is asked directly;
// ungranted namespaces and commands are refused before the engine runs.
func testDispatcher(t T, s *session) {
	pol := policyFor(s.w)
	d := protocol.Dispatcher{Engine: s.e, Grants: protocol.NewGrants(protocol.AgentScopes(pol))}
	u := s.unit("api-staging")
	secret := contract.ReadRequest{Kind: contract.ReadLiveObject, Unit: u.Unit.Ref,
		Object: contract.ResourceKey{Version: "v1", Kind: "Secret", Namespace: u.Unit.Destination.Namespace, Name: "api-credentials"}}
	resp := d.Handle(s.ctx, protocol.Request{Op: protocol.OpRead, Read: &secret})
	if resp.Error == nil || resp.Error.Code != contract.CodeForbidden {
		t.Fatalf("the agent answered a Secret read: %+v", resp.Error)
	}
	noCanary(t, "dispatcher secret read", resp)

	list := d.Handle(s.ctx, protocol.Request{Op: protocol.OpList})
	if list.Error != nil || len(list.Snapshots) != len(s.w.Units) || !list.Final {
		t.Fatalf("list through the agent: error %+v, %d units", list.Error, len(list.Snapshots))
	}

	var narrow []string
	for _, ns := range pol.ManagedNamespaces {
		if ns != "staging" {
			narrow = append(narrow, ns)
		}
	}
	narrowPol := protocol.Policy{ManagedNamespaces: narrow, EngineNamespaces: pol.EngineNamespaces}
	nd := protocol.Dispatcher{Engine: s.e, Grants: protocol.NewGrants(protocol.AgentScopes(narrowPol))}
	tree := contract.ReadRequest{Kind: contract.ReadResourceTree, Unit: u.Unit.Ref}
	if r := nd.Handle(s.ctx, protocol.Request{Op: protocol.OpRead, Read: &tree}); r.Error == nil || r.Error.Code != contract.CodeForbidden {
		t.Fatalf("a tree read in an ungranted namespace was answered: %+v", r.Error)
	}
	logs := &protocol.PodLogsRequest{Namespace: "kube-system", Pod: "coredns-0"}
	if r := d.Handle(s.ctx, protocol.Request{Op: protocol.OpPodLogs, Logs: logs}); r.Error == nil || r.Error.Code != contract.CodeForbidden {
		t.Fatalf("a log read outside the managed namespaces was answered: %+v", r.Error)
	}

	readOnly := []protocol.Scope{{Resource: protocol.ResourceDeliveryUnits, Verbs: []protocol.Verb{protocol.VerbRead}, Namespaces: []string{EngineNamespace}}}
	rd := protocol.Dispatcher{Engine: s.e, Grants: protocol.NewGrants(readOnly)}
	c := cmd("disp-1", u.Unit.Ref, contract.ActionSync)
	if r := rd.Handle(s.ctx, protocol.Request{Op: protocol.OpExecute, Command: &c}); r.Error == nil || r.Error.Code != contract.CodeForbidden {
		t.Fatalf("a command without a command grant was run: %+v", r.Error)
	}
	if got := s.get(u.Unit.Ref).Status.Operation.CommandID; got == c.ID {
		t.Fatal("the refused command reached the engine")
	}
}

// testWire: a response survives the wire, and the decoder refuses unknown fields and mismatched bodies.
func testWire(t T, s *session) {
	snap := s.get(s.unit("api-staging").Unit.Ref)
	var buf strings.Builder
	env := protocol.Envelope{Type: protocol.TypeResponse, ID: "r-1", ReplyTo: "q-1", Response: &protocol.Response{Op: protocol.OpGet, Snapshot: &snap, Final: true}}
	if err := protocol.Encode(&buf, env); err != nil {
		t.Fatalf("Encode: %v", err)
	}
	got, r := protocol.Decode([]byte(buf.String()))
	if r != nil {
		t.Fatalf("Decode: %v", r)
	}
	if got.Response == nil || got.Response.Snapshot == nil || got.Response.Snapshot.Status.Revision.Commit != snap.Status.Revision.Commit {
		t.Fatal("the snapshot did not survive the wire")
	}
	if _, r := protocol.Decode([]byte(`{"protocol":"` + protocol.Version + `","type":"heartbeat","id":"h","heartbeat":{},"surprise":1}`)); r == nil {
		t.Fatal("an envelope with an unknown field was accepted")
	}
	if _, r := protocol.Decode([]byte(`{"protocol":"` + protocol.Version + `","type":"heartbeat","id":"h","ack":{"cursor":"x"}}`)); r == nil {
		t.Fatal("a heartbeat carrying an ack body was accepted")
	}
}
