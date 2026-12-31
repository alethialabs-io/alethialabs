// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package conformance

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
)

// SecretCanary is a value every Secret in the World carries. No answer an adapter gives — a manifest,
// a diff, a live object, a tree, an event, a delta — may contain it.
const SecretCanary = "conformance-secret-canary-7f3a9c"

// EngineNamespace is the namespace the World's units are addressed in.
const EngineNamespace = "delivery-system"

// World is the fixed state every adapter's harness seeds before the suite runs: two environments, two
// services and an add-on in each, and one preview that is asleep. An adapter harness translates it into
// whatever its engine keeps (custom resources, a repository server, a fake API) — that translation is
// the harness's job and lives in the adapter's directory.
type World struct {
	// Now is the clock the World was built at; every timestamp in it is at or before Now.
	Now   time.Time
	Units []WorldUnit
}

// WorldUnit is one unit with its history and its manifests.
type WorldUnit struct {
	Unit   contract.Unit
	Health contract.HealthState
	// History is every revision the unit has run, OLDEST first; the last one is running.
	History []WorldRevision
	// Pending, when set, is a newer commit git has that the unit has not synced: the unit reads
	// out_of_sync until a sync applies it.
	Pending *WorldRevision
}

// WorldRevision is one commit and the objects it renders.
type WorldRevision struct {
	HistoryID  string
	Revision   contract.Revision
	StartedAt  time.Time
	DeployedAt time.Time
	// Objects are the objects the commit renders, in the unit's destination namespace. One is always a
	// Secret carrying SecretCanary.
	Objects []WorldObject
}

// WorldObject is one rendered object.
type WorldObject struct {
	Key  contract.ResourceKey
	YAML string
}

// Running returns the unit's running revision.
func (u WorldUnit) Running() WorldRevision { return u.History[len(u.History)-1] }

// StandardWorld builds the World the suite runs against. It is deterministic.
func StandardWorld() World {
	now := time.Date(2026, 12, 31, 14, 5, 0, 0, time.UTC)
	w := World{Now: now}
	add := func(env, service string, kind contract.UnitKind, revs int, pending bool, preview *contract.Preview) {
		ns := env
		name := service + "-" + env
		if preview != nil {
			ns = fmt.Sprintf("preview-%d", preview.PullRequest)
			name = fmt.Sprintf("%s-pr-%d", service, preview.PullRequest)
		}
		u := WorldUnit{
			Unit: contract.Unit{
				Ref:         contract.UnitRef{Namespace: EngineNamespace, Name: name},
				Kind:        kind,
				Service:     service,
				Environment: env,
				Source: contract.Source{
					RepoURL:        "https://git.example.test/acme/payments-api-deploy.git",
					Path:           env + "/" + service,
					TargetRevision: "main",
				},
				Destination: contract.Destination{Namespace: ns},
				Policy:      contract.SyncPolicy{AutoSync: env != "production", SelfHeal: env != "production", Prune: true},
				Preview:     preview,
			},
			Health: contract.HealthHealthy,
		}
		for i := 0; i < revs; i++ {
			u.History = append(u.History, revision(name, ns, service, i, now.Add(-time.Duration(revs-i)*24*time.Hour)))
		}
		if pending {
			p := revision(name, ns, service, revs, now.Add(-30*time.Minute))
			p.HistoryID = ""
			u.Pending = &p
		}
		if preview != nil && preview.Asleep {
			u.Health = contract.HealthAsleep
		}
		w.Units = append(w.Units, u)
	}
	for _, env := range []string{"production", "staging"} {
		add(env, "api", contract.UnitService, 3, env == "production", nil)
		add(env, "worker", contract.UnitService, 2, false, nil)
		add(env, "cert-manager", contract.UnitAddOn, 1, false, nil)
	}
	idle := now.Add(-3 * time.Hour)
	add("development", "api", contract.UnitService, 1, false, &contract.Preview{PullRequest: 412, Branch: "feat/ledger", Asleep: true, IdleSince: &idle})
	return w
}

// revision builds the i-th revision of a unit: a deterministic commit, image digest and four objects
// (a Deployment, a Service, a ConfigMap whose content changes per revision, and a Secret).
func revision(unit, ns, service string, i int, at time.Time) WorldRevision {
	commit := hash40(fmt.Sprintf("%s#%d", unit, i))
	digest := "sha256:" + hash64(fmt.Sprintf("%s@%d", service, i))
	version := fmt.Sprintf("v1.%d.0", 40+i)
	image := contract.Image{
		Container:  service,
		Repository: "registry.example.test/acme/" + service,
		Tag:        version,
		Digest:     digest,
	}
	objects := []WorldObject{
		{
			Key: contract.ResourceKey{Group: "apps", Version: "v1", Kind: "Deployment", Namespace: ns, Name: service},
			YAML: fmt.Sprintf("apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: %s\n  namespace: %s\nspec:\n  replicas: 3\n  template:\n    spec:\n      containers:\n        - name: %s\n          image: %s@%s\n",
				service, ns, service, image.Repository, digest),
		},
		{
			Key:  contract.ResourceKey{Version: "v1", Kind: "Service", Namespace: ns, Name: service},
			YAML: fmt.Sprintf("apiVersion: v1\nkind: Service\nmetadata:\n  name: %s\n  namespace: %s\nspec:\n  ports:\n    - port: 80\n", service, ns),
		},
		{
			Key:  contract.ResourceKey{Version: "v1", Kind: "ConfigMap", Namespace: ns, Name: service + "-config"},
			YAML: fmt.Sprintf("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: %s-config\n  namespace: %s\ndata:\n  RELEASE: %q\n", service, ns, version),
		},
		{
			Key:  contract.ResourceKey{Version: "v1", Kind: "Secret", Namespace: ns, Name: service + "-credentials"},
			YAML: fmt.Sprintf("apiVersion: v1\nkind: Secret\nmetadata:\n  name: %s-credentials\n  namespace: %s\nstringData:\n  password: %s\n", service, ns, SecretCanary),
		},
	}
	return WorldRevision{
		HistoryID:  fmt.Sprintf("%d", i+1),
		Revision:   contract.Revision{Commit: commit, Images: []contract.Image{image}, Version: version},
		StartedAt:  at.Add(-2 * time.Minute),
		DeployedAt: at,
		Objects:    objects,
	}
}

// hash40 returns a deterministic 40-hex commit-like id for s.
func hash40(s string) string { return hash64(s)[:40] }

// hash64 returns the hex SHA-256 of s.
func hash64(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}
