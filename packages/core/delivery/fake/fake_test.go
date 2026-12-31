// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package fake_test

import (
	"context"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/conformance"
	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
	"github.com/alethialabs-io/alethialabs/packages/core/delivery/fake"
)

// driver adapts a fake engine to the conformance suite.
type driver struct{ e *fake.Engine }

// Engine returns the engine under test.
func (d driver) Engine() contract.Engine { return d.e }

// Converge finishes every started operation.
func (d driver) Converge(ctx context.Context) error { return d.e.Converge(ctx) }

// seed translates the conformance World into the fake's seed.
func seed(w conformance.World) fake.Seed {
	var s fake.Seed
	for _, u := range w.Units {
		su := fake.SeedUnit{Unit: u.Unit, Health: u.Health}
		for _, r := range u.History {
			su.History = append(su.History, rev(r))
		}
		if u.Pending != nil {
			p := rev(*u.Pending)
			su.Pending = &p
		}
		s.Units = append(s.Units, su)
	}
	return s
}

// rev translates one World revision.
func rev(r conformance.WorldRevision) fake.SeedRevision {
	out := fake.SeedRevision{HistoryID: r.HistoryID, Revision: r.Revision, StartedAt: r.StartedAt, DeployedAt: r.DeployedAt}
	for _, o := range r.Objects {
		out.Objects = append(out.Objects, fake.SeedObject{Key: o.Key, YAML: o.YAML})
	}
	return out
}

// TestConformance holds the fake, with every capability, to the whole suite.
func TestConformance(t *testing.T) {
	conformance.Run(t, func(t *testing.T, w conformance.World) conformance.Driver {
		return driver{fake.New(fake.Options{Now: w.Now}, seed(w))}
	})
}

// TestConformanceLimited holds a fake that lacks every optional capability to the same suite: each is
// refused, typed, with the reason it states (the shape a second engine without, say, a native rollback
// will have).
func TestConformanceLimited(t *testing.T) {
	unsupported := map[contract.Capability]string{}
	mandatory := map[contract.Capability]bool{}
	for _, c := range conformance.MandatoryCapabilities {
		mandatory[c] = true
	}
	for _, c := range contract.Capabilities {
		if !mandatory[c] {
			unsupported[c] = "this engine has no " + string(c) + " operation"
		}
	}
	conformance.Run(t, func(t *testing.T, w conformance.World) conformance.Driver {
		return driver{fake.New(fake.Options{Name: "limited", DisplayName: "Limited engine", Now: w.Now, Unsupported: unsupported}, seed(w))}
	})
}
