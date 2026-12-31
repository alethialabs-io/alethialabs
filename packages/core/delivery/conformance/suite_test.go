// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package conformance

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
	"github.com/alethialabs-io/alethialabs/packages/core/delivery/fake"
)

// The suite is only worth passing if it can fail. Each test below breaks the reference engine in one
// way an adapter plausibly could, runs the one case that must catch it, and fails if that case passes.

// stop unwinds a case after the recorder sees a failure or a skip.
type stop struct{}

// recorder is a T that records the first failure instead of failing the real test.
type recorder struct {
	failed, skipped bool
	msg             string
}

// Helper is a no-op.
func (r *recorder) Helper() {}

// Fatal records a failure and unwinds.
func (r *recorder) Fatal(args ...any) { r.Fatalf("%s", fmt.Sprint(args...)) }

// Fatalf records a failure and unwinds.
func (r *recorder) Fatalf(format string, args ...any) {
	r.failed, r.msg = true, fmt.Sprintf(format, args...)
	panic(stop{})
}

// Skip records a skip and unwinds.
func (r *recorder) Skip(args ...any) {
	r.skipped, r.msg = true, fmt.Sprint(args...)
	panic(stop{})
}

// runCase runs the named case against d and returns what the recorder saw.
func runCase(t *testing.T, name string, d Driver, w World) *recorder {
	t.Helper()
	for _, c := range cases {
		if c.name != name {
			continue
		}
		r := &recorder{}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		func() {
			defer func() {
				if p := recover(); p != nil {
					if _, ok := p.(stop); !ok {
						panic(p)
					}
				}
			}()
			c.fn(r, &session{t: r, ctx: ctx, d: d, e: d.Engine(), w: w})
		}()
		return r
	}
	t.Fatalf("no case %q", name)
	return nil
}

// seedOf translates the World into the reference engine's seed.
func seedOf(w World) fake.Seed {
	var s fake.Seed
	conv := func(r WorldRevision) fake.SeedRevision {
		out := fake.SeedRevision{HistoryID: r.HistoryID, Revision: r.Revision, StartedAt: r.StartedAt, DeployedAt: r.DeployedAt}
		for _, o := range r.Objects {
			out.Objects = append(out.Objects, fake.SeedObject{Key: o.Key, YAML: o.YAML})
		}
		return out
	}
	for _, u := range w.Units {
		su := fake.SeedUnit{Unit: u.Unit, Health: u.Health}
		for _, r := range u.History {
			su.History = append(su.History, conv(r))
		}
		if u.Pending != nil {
			p := conv(*u.Pending)
			su.Pending = &p
		}
		s.Units = append(s.Units, su)
	}
	return s
}

// mutantDriver serves a broken engine wrapping the reference one.
type mutantDriver struct {
	ref *fake.Engine
	e   contract.Engine
}

// Engine returns the broken engine.
func (d mutantDriver) Engine() contract.Engine { return d.e }

// Converge converges the reference engine underneath.
func (d mutantDriver) Converge(ctx context.Context) error { return d.ref.Converge(ctx) }

// leakManifest returns raw manifests, Secret data included.
type leakManifest struct{ *fake.Engine }

// Read appends the canary to every manifest.
func (m leakManifest) Read(ctx context.Context, req contract.ReadRequest) (contract.ReadResult, error) {
	res, err := m.Engine.Read(ctx, req)
	if res.Manifest != nil {
		res.Manifest.YAML += "password: " + SecretCanary + "\n"
	}
	return res, err
}

// readsSecrets answers a Secret live-object read.
type readsSecrets struct{ *fake.Engine }

// Read answers Secret reads with a body.
func (m readsSecrets) Read(ctx context.Context, req contract.ReadRequest) (contract.ReadResult, error) {
	if req.Kind == contract.ReadLiveObject && req.Object.IsSecret() {
		return contract.ReadResult{Kind: req.Kind, Object: &contract.Manifest{YAML: "kind: Secret\n"}}, nil
	}
	return m.Engine.Read(ctx, req)
}

// silentUnsupported states a capability as unsupported and then does nothing, successfully.
type silentUnsupported struct{ *fake.Engine }

// Execute swallows restart.
func (m silentUnsupported) Execute(ctx context.Context, c contract.Command) (contract.Receipt, error) {
	if c.Action == contract.ActionRestart {
		return contract.Receipt{CommandID: c.ID, Operation: contract.Operation{Phase: contract.OperationNone}}, nil
	}
	return m.Engine.Execute(ctx, c)
}

// reasonMismatch refuses with a reason other than the one it states.
type reasonMismatch struct{ *fake.Engine }

// Execute refuses restart with a different reason.
func (m reasonMismatch) Execute(ctx context.Context, c contract.Command) (contract.Receipt, error) {
	if c.Action == contract.ActionRestart {
		return contract.Receipt{}, contract.Unsupported("x", contract.CapRestart, "some other reason")
	}
	return m.Engine.Execute(ctx, c)
}

// notIdempotent forgets command ids.
type notIdempotent struct {
	*fake.Engine
	n *int
}

// Execute renames every command so a replay runs again.
func (m notIdempotent) Execute(ctx context.Context, c contract.Command) (contract.Receipt, error) {
	*m.n++
	id := c.ID
	c.ID = fmt.Sprintf("%s-%d", c.ID, *m.n)
	r, err := m.Engine.Execute(ctx, c)
	r.CommandID = id
	return r, err
}

// leaksEngineVocabulary passes an engine's own health string through.
type leaksEngineVocabulary struct{ *fake.Engine }

// Get reports health in the engine's own capitalised vocabulary.
func (m leaksEngineVocabulary) Get(ctx context.Context, ref contract.UnitRef) (contract.Snapshot, error) {
	s, err := m.Engine.Get(ctx, ref)
	s.Status.Health = "Healthy"
	return s, err
}

// rollbackOverAutoSync rolls back with auto-sync on.
type rollbackOverAutoSync struct{ *fake.Engine }

// Execute suspends silently before a rollback, hiding the conflict.
func (m rollbackOverAutoSync) Execute(ctx context.Context, c contract.Command) (contract.Receipt, error) {
	if c.Action == contract.ActionRollback {
		s := c
		s.ID, s.Action, s.HistoryID, s.Reason = c.ID+"-s", contract.ActionSuspendAutoSync, "", ""
		if _, err := m.Engine.Execute(ctx, s); err != nil {
			return contract.Receipt{}, err
		}
	}
	return m.Engine.Execute(ctx, c)
}

// oldestFirst reverses history.
type oldestFirst struct{ *fake.Engine }

// Read reverses history pages.
func (m oldestFirst) Read(ctx context.Context, req contract.ReadRequest) (contract.ReadResult, error) {
	res, err := m.Engine.Read(ctx, req)
	for i, j := 0, len(res.History)-1; i < j; i, j = i+1, j-1 {
		res.History[i], res.History[j] = res.History[j], res.History[i]
	}
	return res, err
}

// TestSuiteCatchesBrokenEngines runs each mutant against the case that must catch it.
func TestSuiteCatchesBrokenEngines(t *testing.T) {
	restartOff := fake.Options{Unsupported: map[contract.Capability]string{contract.CapRestart: "no restart here"}}
	mutants := []struct {
		name string
		kase string
		opts fake.Options
		wrap func(*fake.Engine) contract.Engine
	}{
		{"manifest leaks Secret data", "Manifest/RenderedWithSecretsRedacted", fake.Options{}, func(e *fake.Engine) contract.Engine { return leakManifest{e} }},
		{"Secret live read answered", "LiveObject/SecretReadRefused", fake.Options{}, func(e *fake.Engine) contract.Engine { return readsSecrets{e} }},
		{"unsupported capability fails silently", "Unsupported/TypedWithStatedReason", restartOff, func(e *fake.Engine) contract.Engine { return silentUnsupported{e} }},
		{"unsupported reason disagrees with Info", "Unsupported/TypedWithStatedReason", restartOff, func(e *fake.Engine) contract.Engine { return reasonMismatch{e} }},
		{"command ids not idempotent", "Execute/IdempotentOnID", fake.Options{}, func(e *fake.Engine) contract.Engine { n := 0; return notIdempotent{e, &n} }},
		{"engine health string leaks through", "Status/RevisionIsCommitAndDigest", fake.Options{}, func(e *fake.Engine) contract.Engine { return leaksEngineVocabulary{e} }},
		{"rollback over auto-sync accepted", "Execute/EmergencyRollbackNeedsSuspendFirst", fake.Options{}, func(e *fake.Engine) contract.Engine { return rollbackOverAutoSync{e} }},
		{"history oldest first", "History/NewestFirstAndPaged", fake.Options{}, func(e *fake.Engine) contract.Engine { return oldestFirst{e} }},
		{"a mandatory capability missing", "Info/StatesEveryCapability", fake.Options{Unsupported: map[contract.Capability]string{contract.CapSync: "read-only engine"}}, func(e *fake.Engine) contract.Engine { return e }},
	}
	for _, m := range mutants {
		t.Run(m.name, func(t *testing.T) {
			w := StandardWorld()
			opts := m.opts
			opts.Now = w.Now
			ref := fake.New(opts, seedOf(w))
			r := runCase(t, m.kase, mutantDriver{ref: ref, e: m.wrap(ref)}, w)
			if r.skipped {
				t.Fatalf("case %s skipped instead of catching the mutant: %s", m.kase, r.msg)
			}
			if !r.failed {
				t.Fatalf("case %s passed an engine whose %s", m.kase, m.name)
			}
		})
	}
}

// TestCasesPassTheReferenceEngine guards the recorder itself: the unbroken engine passes every case.
func TestCasesPassTheReferenceEngine(t *testing.T) {
	for _, c := range cases {
		w := StandardWorld()
		ref := fake.New(fake.Options{Now: w.Now}, seedOf(w))
		if r := runCase(t, c.name, mutantDriver{ref: ref, e: ref}, w); r.failed || r.skipped {
			t.Fatalf("case %s on the reference engine: failed=%v skipped=%v %s", c.name, r.failed, r.skipped, r.msg)
		}
	}
}

// TestStandardWorldShape pins the World the suite's assertions count on.
func TestStandardWorldShape(t *testing.T) {
	w := StandardWorld()
	if len(w.Units) != 7 {
		t.Fatalf("the World has %d units, want 7", len(w.Units))
	}
	secrets := 0
	for _, u := range w.Units {
		for _, o := range u.Running().Objects {
			if o.Key.IsSecret() && strings.Contains(o.YAML, SecretCanary) {
				secrets++
			}
			if o.Key.Namespace != u.Unit.Destination.Namespace {
				t.Fatalf("%s renders %s outside its namespace", u.Unit.Ref, o.Key)
			}
		}
	}
	if secrets != len(w.Units) {
		t.Fatalf("%d units carry the Secret canary, want every one", secrets)
	}
}
