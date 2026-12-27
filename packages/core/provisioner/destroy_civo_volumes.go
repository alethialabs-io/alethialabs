// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
)

// On Civo a volume the CSI driver created for a PersistentVolumeClaim outlives the cluster, and it
// holds the cluster's network: Civo refuses to delete a network that a volume is on
// (`DatabaseNetworkInUseByVolumes`). Measured on the floor proof of 2026-12-27
// (infra/templates/project/civo/README.md): `tofu destroy` deleted the cluster in 11 s and then
// retried the network delete for five minutes, until the volume was deleted by hand. Left alone it
// fails at the network's 30-minute timeout, with the volume still billed.
//
// The volume cannot go first: it is attached until the cluster is gone, and Civo deletes only an
// `available` volume. It cannot go after: the network is deleted in the same `tofu destroy`. So the
// sweep runs ALONGSIDE the destroy and deletes each of the cluster's volumes as soon as it detaches;
// the provider's own network-delete retry then succeeds.
//
// WHICH VOLUMES — never one outside this environment:
//   - a volume Civo reported attached to this cluster (`cluster_id`) before the destroy started. The
//     id is recorded then, because Civo clears `cluster_id` once the cluster is gone;
//   - a volume on this environment's network, only when the state MANAGES that network (the template
//     created it). An attached network (provision_network = false) may carry another tenant's
//     volumes, so on one only the recorded volumes are touched.
//
// Bounded and logged: the sweep stops when the destroy returns, each deletion is one log line, and a
// volume still left afterwards is named as still billing. A failure here never fails the teardown
// by itself; the destroy's own result decides that.

// civoVolumePoll is how often the volumes are re-listed during the destroy. A var so a test can
// shorten it.
var civoVolumePoll = 10 * time.Second

// The Civo calls, as variables so the policy can be driven without a Civo account.
var (
	civoListVolumes  = cloud.ListCivoVolumes
	civoDeleteVolume = cloud.DeleteCivoVolume
)

// civoVolumeScope names what a civo environment's teardown may delete. The zero value sweeps
// nothing.
type civoVolumeScope struct {
	Region      string
	NetworkID   string
	ClusterID   string
	OwnsNetwork bool
	// recorded holds the ids of the volumes attached to ClusterID before the destroy.
	recorded map[string]bool
}

// civoVolumeScopeFromState reads the scope from the environment's STATE, not its outputs. Measured
// on the second proof of 2026-12-27: the civo provider failed an apply after the cluster was built
// (its pool-label check timed out), and a failed apply writes no outputs, so a scope read from the
// outputs was empty and the destroy hung on the network exactly as before. The resources are in the
// state either way.
//
// The network counts as the environment's own only when the state manages a `civo_network` with
// that id, i.e. the template created it. An attached network is read through a data source and is
// never the environment's to sweep. The scope is empty for any other provider.
func civoVolumeScopeFromState(providerSlug string, st *tfjson.State) civoVolumeScope {
	if providerSlug != "civo" || st == nil || st.Values == nil || st.Values.RootModule == nil {
		return civoVolumeScope{}
	}
	var s civoVolumeScope
	ownedNetwork := ""
	for _, r := range st.Values.RootModule.Resources {
		if r == nil || r.Mode != tfjson.ManagedResourceMode {
			continue
		}
		switch r.Type {
		case "civo_kubernetes_cluster":
			s.ClusterID = stateString(r.AttributeValues, "id")
			s.NetworkID = stateString(r.AttributeValues, "network_id")
			s.Region = stateString(r.AttributeValues, "region")
		case "civo_network":
			ownedNetwork = stateString(r.AttributeValues, "id")
			if s.Region == "" {
				s.Region = stateString(r.AttributeValues, "region")
			}
		}
	}
	if s.NetworkID == "" {
		s.NetworkID = ownedNetwork
	}
	s.OwnsNetwork = ownedNetwork != "" && ownedNetwork == s.NetworkID
	if !s.active() {
		return civoVolumeScope{}
	}
	return s
}

// stateString reads one string attribute of a state resource.
func stateString(attrs map[string]interface{}, key string) string {
	v, _ := attrs[key].(string)
	return strings.TrimSpace(v)
}

// active reports whether there is anything to sweep: a region, and a cluster or a network of the
// environment's own.
func (s civoVolumeScope) active() bool {
	return s.Region != "" && (s.ClusterID != "" || (s.OwnsNetwork && s.NetworkID != ""))
}

// belongs reports whether a volume is this environment's to delete.
func (s civoVolumeScope) belongs(v cloud.CivoVolume) bool {
	if v.ID == "" {
		return false
	}
	if s.recorded[v.ID] || (s.ClusterID != "" && v.ClusterID == s.ClusterID) {
		return true
	}
	return s.OwnsNetwork && s.NetworkID != "" && v.NetworkID == s.NetworkID
}

// recordCivoVolumes lists the volumes attached to the cluster before the destroy, so they can still
// be recognised once Civo has cleared their `cluster_id`. A failed list is logged and leaves only
// the network rule.
func recordCivoVolumes(ctx context.Context, out io.Writer, s civoVolumeScope) civoVolumeScope {
	if !s.active() {
		return s
	}
	s.recorded = map[string]bool{}
	vols, err := civoListVolumes(ctx, s.Region)
	if err != nil {
		fmt.Fprintf(out, "   Warning: could not list the cluster's Civo volumes before the destroy: %v\n", err)
		return s
	}
	var names []string
	for _, v := range vols {
		if s.belongs(v) {
			s.recorded[v.ID] = true
			names = append(names, civoVolumeLabel(v))
		}
	}
	if len(names) > 0 {
		sort.Strings(names)
		fmt.Fprintf(out, "   %d Civo volume(s) belong to this cluster and outlive it; each is deleted as soon as it detaches: %s\n",
			len(names), strings.Join(names, ", "))
	}
	return s
}

// civoVolumeLabel names a volume in a log line.
func civoVolumeLabel(v cloud.CivoVolume) string {
	if v.Name != "" {
		return fmt.Sprintf("%s (%s, %d GB)", v.Name, v.ID, v.SizeGB)
	}
	return fmt.Sprintf("%s (%d GB)", v.ID, v.SizeGB)
}

// civoSweep deletes this environment's detached volumes. It is safe to run from two goroutines in
// turn: one pass at a time, guarded by mu.
type civoSweep struct {
	scope   civoVolumeScope
	out     io.Writer
	mu      sync.Mutex
	deleted map[string]bool
}

// pass lists the region's volumes once and deletes every one of this environment's that is
// `available`. It returns how many it deleted and the ones of this environment still present.
func (w *civoSweep) pass(ctx context.Context) (int, []cloud.CivoVolume, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	vols, err := civoListVolumes(ctx, w.scope.Region)
	if err != nil {
		return 0, nil, err
	}
	n := 0
	var left []cloud.CivoVolume
	for _, v := range vols {
		if !w.scope.belongs(v) || w.deleted[v.ID] {
			continue
		}
		if v.Status != cloud.CivoVolumeAvailable {
			left = append(left, v)
			continue
		}
		if err := civoDeleteVolume(ctx, w.scope.Region, v.ID); err != nil {
			fmt.Fprintf(w.out, "   Warning: could not delete Civo volume %s: %v\n", civoVolumeLabel(v), err)
			left = append(left, v)
			continue
		}
		w.deleted[v.ID] = true
		n++
		fmt.Fprintf(w.out, "   Deleted Civo volume %s, which the cluster's storage driver created and the cluster left behind.\n", civoVolumeLabel(v))
	}
	return n, left, nil
}

// destroyWithCivoVolumeSweep runs destroy while sweeping this environment's volumes, then sweeps
// once more and names any volume still left. When the destroy failed and the sweep deleted a volume,
// and retry is set, the destroy runs once more: it most likely failed on the network that volume
// held. A reviewed plan passes retry = false, because a second attempt would be an unreviewed
// teardown.
func destroyWithCivoVolumeSweep(ctx context.Context, out io.Writer, s civoVolumeScope, retry bool, destroy func() error) error {
	if !s.active() {
		return destroy()
	}
	s = recordCivoVolumes(ctx, out, s)
	w := &civoSweep{scope: s, out: out, deleted: map[string]bool{}}

	sweepCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(civoVolumePoll)
		defer t.Stop()
		for {
			select {
			case <-sweepCtx.Done():
				return
			case <-t.C:
				if _, _, err := w.pass(sweepCtx); err != nil && sweepCtx.Err() == nil {
					fmt.Fprintf(out, "   Warning: could not list Civo volumes during the destroy: %v\n", err)
				}
			}
		}
	}()
	err := destroy()
	stop()
	<-done

	if ctx.Err() != nil {
		return err
	}
	n, left, perr := w.pass(ctx)
	if err != nil && retry && (n > 0 || len(w.deleted) > 0) {
		fmt.Fprintln(out, "   Retrying the destroy now that the cluster's volumes are gone.")
		err = destroy()
		_, left, perr = w.pass(ctx)
	}
	switch {
	case perr != nil:
		fmt.Fprintf(out, "   Warning: could not confirm the cluster's Civo volumes are gone: %v\n", perr)
	case len(left) > 0:
		names := make([]string, 0, len(left))
		for _, v := range left {
			names = append(names, civoVolumeLabel(v)+" "+v.Status)
		}
		sort.Strings(names)
		fmt.Fprintf(out, "   WARNING — %d Civo volume(s) of this cluster still exist and still bill: %s\n",
			len(left), strings.Join(names, ", "))
	}
	return err
}
