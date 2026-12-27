// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
)

// fakeCivo is a region's volumes, changed by the test and by deletes.
type fakeCivo struct {
	mu      sync.Mutex
	vols    map[string]cloud.CivoVolume
	deleted []string
}

// set replaces one volume.
func (f *fakeCivo) set(v cloud.CivoVolume) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.vols[v.ID] = v
}

// stubCivo installs f as the Civo API for one test.
func stubCivo(t *testing.T, f *fakeCivo) {
	t.Helper()
	pl, pd, pp := civoListVolumes, civoDeleteVolume, civoVolumePoll
	civoListVolumes = func(_ context.Context, region string) ([]cloud.CivoVolume, error) {
		if region != "FRA1" {
			t.Errorf("listed region %q, want FRA1", region)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		out := make([]cloud.CivoVolume, 0, len(f.vols))
		for _, v := range f.vols {
			out = append(out, v)
		}
		return out, nil
	}
	civoDeleteVolume = func(_ context.Context, _ string, id string) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		v, ok := f.vols[id]
		if !ok {
			return errors.New("not found")
		}
		if v.Status != cloud.CivoVolumeAvailable {
			return errors.New("volume is attached")
		}
		delete(f.vols, id)
		f.deleted = append(f.deleted, id)
		return nil
	}
	civoVolumePoll = time.Millisecond
	t.Cleanup(func() { civoListVolumes, civoDeleteVolume, civoVolumePoll = pl, pd, pp })
}

// civoState is a civo environment's state: the cluster, and the network when ownNetwork is set
// (the template created it) or a data source read of it when not.
func civoState(cluster, ownNetwork bool) *tfjson.State {
	var res []*tfjson.StateResource
	if cluster {
		res = append(res, &tfjson.StateResource{Mode: tfjson.ManagedResourceMode, Type: "civo_kubernetes_cluster",
			AttributeValues: map[string]interface{}{"id": "cl-1", "network_id": "net-1", "region": "FRA1"}})
	}
	if ownNetwork {
		res = append(res, &tfjson.StateResource{Mode: tfjson.ManagedResourceMode, Type: "civo_network",
			AttributeValues: map[string]interface{}{"id": "net-1", "region": "FRA1"}})
	} else {
		res = append(res, &tfjson.StateResource{Mode: tfjson.DataResourceMode, Type: "civo_network",
			AttributeValues: map[string]interface{}{"id": "net-1", "region": "FRA1"}})
	}
	return &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{Resources: res}}}
}

// TestCivoVolumeScopeFromState pins where the scope comes from (the state, which a failed apply
// leaves complete), that only civo has one, and the network rule: owned only when the state manages it.
func TestCivoVolumeScopeFromState(t *testing.T) {
	got := civoVolumeScopeFromState("civo", civoState(true, true))
	if got.Region != "FRA1" || got.ClusterID != "cl-1" || got.NetworkID != "net-1" || !got.OwnsNetwork {
		t.Errorf("scope = %+v", got)
	}
	if civoVolumeScopeFromState("hetzner", civoState(true, true)).active() {
		t.Error("a non-civo provider must have no scope")
	}
	if civoVolumeScopeFromState("civo", nil).active() || civoVolumeScopeFromState("civo", &tfjson.State{}).active() {
		t.Error("no state must mean no scope")
	}
	if civoVolumeScopeFromState("civo", civoState(true, false)).OwnsNetwork {
		t.Error("an attached network (a data source) must not be treated as the environment's own")
	}
	// A destroy that already removed the cluster: the owned network is still swept.
	left := civoVolumeScopeFromState("civo", civoState(false, true))
	if !left.active() || left.ClusterID != "" || !left.OwnsNetwork {
		t.Errorf("network-only scope = %+v", left)
	}
	// And with neither a cluster nor an owned network there is nothing of ours to sweep.
	if civoVolumeScopeFromState("civo", civoState(false, false)).active() {
		t.Error("an attached network with no cluster must have no scope")
	}
	// An empty cluster id never matches a detached volume's empty cluster_id.
	if left.belongs(cloud.CivoVolume{ID: "x", NetworkID: "net-9"}) {
		t.Error("a volume on another network matched an empty cluster id")
	}
}

// TestCivoSweep_DeletesTheClustersVolumeOnceItDetaches is the measured case: the PVC's volume is
// attached while the cluster exists, detaches when the destroy deletes the cluster, and must be gone
// before the destroy reaches the network. Another tenant's volume, on another network and another
// cluster, is never touched.
func TestCivoSweep_DeletesTheClustersVolumeOnceItDetaches(t *testing.T) {
	f := &fakeCivo{vols: map[string]cloud.CivoVolume{
		"pvc":   {ID: "pvc", Name: "pvc-1", ClusterID: "cl-1", NetworkID: "net-1", Status: "attached", SizeGB: 1},
		"other": {ID: "other", Name: "keep", ClusterID: "cl-9", NetworkID: "net-9", Status: cloud.CivoVolumeAvailable},
	}}
	stubCivo(t, f)
	var out bytes.Buffer
	scope := civoVolumeScopeFromState("civo", civoState(true, true))
	err := destroyWithCivoVolumeSweep(context.Background(), &out, scope, true, func() error {
		// The cluster is deleted: Civo clears cluster_id and the volume becomes available.
		f.set(cloud.CivoVolume{ID: "pvc", Name: "pvc-1", NetworkID: "net-1", Status: cloud.CivoVolumeAvailable, SizeGB: 1})
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			f.mu.Lock()
			_, held := f.vols["pvc"]
			f.mu.Unlock()
			if !held {
				return nil // the network delete succeeds
			}
			time.Sleep(time.Millisecond)
		}
		return errors.New("DatabaseNetworkInUseByVolumes")
	})
	if err != nil {
		t.Fatalf("destroy: %v\n%s", err, out.String())
	}
	if len(f.deleted) != 1 || f.deleted[0] != "pvc" {
		t.Errorf("deleted %v, want only pvc", f.deleted)
	}
	if !strings.Contains(out.String(), "Deleted Civo volume pvc-1") {
		t.Errorf("the deletion is not logged:\n%s", out.String())
	}
}

// TestCivoSweep_AttachedNetworkTouchesOnlyRecordedVolumes: on a network the environment did not
// create, a detached volume of someone else on that network stays, and the cluster's own (recorded
// while attached, before the destroy) goes.
func TestCivoSweep_AttachedNetworkTouchesOnlyRecordedVolumes(t *testing.T) {
	f := &fakeCivo{vols: map[string]cloud.CivoVolume{
		"mine":   {ID: "mine", ClusterID: "cl-1", NetworkID: "net-1", Status: "attached"},
		"theirs": {ID: "theirs", NetworkID: "net-1", Status: cloud.CivoVolumeAvailable},
	}}
	stubCivo(t, f)
	var out bytes.Buffer
	scope := civoVolumeScopeFromState("civo", civoState(true, false))
	err := destroyWithCivoVolumeSweep(context.Background(), &out, scope, false, func() error {
		f.set(cloud.CivoVolume{ID: "mine", NetworkID: "net-1", Status: cloud.CivoVolumeAvailable})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.deleted) != 1 || f.deleted[0] != "mine" {
		t.Errorf("deleted %v, want only mine", f.deleted)
	}
	if _, ok := f.vols["theirs"]; !ok {
		t.Error("a volume outside this cluster was deleted")
	}
}

// TestCivoSweep_RetriesAFailedDestroyOnceAfterDeleting: a destroy that failed while the sweep was
// freeing its network runs once more, and only when a volume was deleted.
func TestCivoSweep_RetriesAFailedDestroyOnceAfterDeleting(t *testing.T) {
	f := &fakeCivo{vols: map[string]cloud.CivoVolume{
		"pvc": {ID: "pvc", ClusterID: "cl-1", NetworkID: "net-1", Status: "attached"},
	}}
	stubCivo(t, f)
	scope := civoVolumeScopeFromState("civo", civoState(true, true))
	calls := 0
	err := destroyWithCivoVolumeSweep(context.Background(), &bytes.Buffer{}, scope, true, func() error {
		calls++
		if calls == 1 {
			f.set(cloud.CivoVolume{ID: "pvc", NetworkID: "net-1", Status: cloud.CivoVolumeAvailable})
			return errors.New("network in use")
		}
		return nil
	})
	if err != nil || calls != 2 {
		t.Errorf("err = %v after %d destroys, want success after 2", err, calls)
	}

	// Nothing deleted: the failure is returned as it was, with no second destroy.
	f2 := &fakeCivo{vols: map[string]cloud.CivoVolume{}}
	stubCivo(t, f2)
	calls = 0
	boom := errors.New("quota")
	if err := destroyWithCivoVolumeSweep(context.Background(), &bytes.Buffer{}, scope, true, func() error {
		calls++
		return boom
	}); !errors.Is(err, boom) || calls != 1 {
		t.Errorf("err = %v after %d destroys, want the first failure and no retry", err, calls)
	}
}

// TestCivoSweep_NamesAVolumeStillLeft: a volume that never detached is reported as still billing.
func TestCivoSweep_NamesAVolumeStillLeft(t *testing.T) {
	f := &fakeCivo{vols: map[string]cloud.CivoVolume{
		"stuck": {ID: "stuck", Name: "pvc-stuck", ClusterID: "cl-1", NetworkID: "net-1", Status: "attached", SizeGB: 5},
	}}
	stubCivo(t, f)
	var out bytes.Buffer
	scope := civoVolumeScopeFromState("civo", civoState(true, true))
	_ = destroyWithCivoVolumeSweep(context.Background(), &out, scope, false, func() error { return nil })
	if !strings.Contains(out.String(), "still bill") || !strings.Contains(out.String(), "pvc-stuck") {
		t.Errorf("the volume left behind is not named:\n%s", out.String())
	}
}

// TestCivoSweep_InactiveScopeOnlyDestroys: every other cloud runs the destroy and nothing else.
func TestCivoSweep_InactiveScopeOnlyDestroys(t *testing.T) {
	pl := civoListVolumes
	civoListVolumes = func(context.Context, string) ([]cloud.CivoVolume, error) {
		t.Error("the Civo API was called for a non-civo destroy")
		return nil, nil
	}
	t.Cleanup(func() { civoListVolumes = pl })
	ran := false
	if err := destroyWithCivoVolumeSweep(context.Background(), &bytes.Buffer{}, civoVolumeScope{}, true, func() error {
		ran = true
		return nil
	}); err != nil || !ran {
		t.Errorf("err = %v, ran = %v", err, ran)
	}
}
