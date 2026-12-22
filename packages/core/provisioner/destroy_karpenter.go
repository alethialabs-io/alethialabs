// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/format"
)

// Karpenter's nodes are not in the state file. Karpenter launches them itself, so `tofu destroy`
// deletes the managed node group and the cluster and never learns about them; the instances keep
// running in the environment's subnets with their network interfaces, and the destroy then fails on
// those subnets and the node security group with DependencyViolation.
//
// Karpenter terminates its own instances when their NodeClaims are deleted, but only while it is
// running, and on an Alethia cluster it is an ArgoCD Application: deleting the Applications removes
// it. So its nodes are released in the same window as the load balancers, before the Applications
// are marked for deletion: the NodePools first (so nothing is provisioned to replace a node), then
// the NodeClaims, and the claims are WAITED for, because a NodeClaim's finalizer is removed only
// once its instance is terminated. This is the teardown order the Karpenter docs give for a cluster
// that is about to be deleted.
//
// BEST EFFORT, like the rest of the release: a cluster without Karpenter skips it silently, and any
// other failure is logged and the teardown goes on.

// karpenterDrainTimeout bounds the wait for the NodeClaims to go. A var so a test can drive the
// give-up path without waiting.
var karpenterDrainTimeout = 5 * time.Minute

// karpenterNodeClaims and karpenterNodePools are the resources, group-qualified so a cluster with an
// unrelated `nodeclaims` kind is not read.
const (
	karpenterNodeClaims = "nodeclaims.karpenter.sh"
	karpenterNodePools  = "nodepools.karpenter.sh"
)

// releaseKarpenterNodes deletes Karpenter's NodePools and NodeClaims and waits, bounded by
// karpenterDrainTimeout, until no NodeClaim is left. It reports whether the cluster ended with none.
func releaseKarpenterNodes(ctx context.Context, out io.Writer) bool {
	listOut, err := runKubectlBounded(ctx, lbKubectlTimeout, "get", karpenterNodeClaims, "-o", "json")
	switch {
	case err != nil && noIngressAPI(err):
		// The same "no such resource type" answer: this cluster has no Karpenter.
		return true
	case err != nil:
		fmt.Fprintf(out, "   Could not read Karpenter's NodeClaims (%v); its nodes, if any, are left to the destroy.\n", err)
		return false
	}
	n, err := countItems([]byte(listOut))
	if err != nil {
		fmt.Fprintf(out, "   Could not read Karpenter's NodeClaims (%v); its nodes, if any, are left to the destroy.\n", err)
		return false
	}
	if n == 0 {
		return true
	}

	fmt.Fprintf(out, "   Releasing %d Karpenter node(s) before destroy: their instances are not in the state file.\n", n)
	for _, kind := range []string{karpenterNodePools, karpenterNodeClaims} {
		if _, derr := runKubectlBounded(ctx, lbKubectlTimeout, "delete", kind, "--all", "--ignore-not-found", "--wait=false"); derr != nil {
			fmt.Fprintf(out, "   Warning: could not delete the %s: %v\n", kind, derr)
		}
	}

	started := time.Now()
	deadline := started.Add(karpenterDrainTimeout)
	for {
		listOut, err := runKubectlBounded(ctx, lbKubectlTimeout, "get", karpenterNodeClaims, "-o", "json")
		if err == nil {
			if left, perr := countItems([]byte(listOut)); perr == nil && left == 0 {
				fmt.Fprintf(out, "   Karpenter's nodes released after %s.\n", format.Duration(time.Since(started)))
				return true
			} else if perr == nil {
				n = left
			}
		}
		if time.Now().After(deadline) {
			fmt.Fprintf(out, "   Warning: %d Karpenter NodeClaim(s) still present after %s; their instances may hold the "+
				"network the destroy deletes.\n", n, format.Duration(karpenterDrainTimeout))
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(lbReleasePoll):
		}
	}
}
