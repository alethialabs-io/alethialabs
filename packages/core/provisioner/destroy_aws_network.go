// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/cloud"
	coreaws "github.com/alethialabs-io/alethialabs/packages/core/cloud/aws"
)

// On AWS two kinds of network interface outlive what the cluster release removes, and each holds a
// subnet (and the node security group) that `tofu destroy` then cannot delete:
//
//   - a load balancer's interfaces, which stay for a few minutes after the load balancer itself is
//     released (destroy_loadbalancers.go releases it and sees its Kubernetes object gone);
//   - the VPC CNI's own interfaces, left unattached (`available`) when a node is terminated while the
//     CNI held one detached. The CNI's leaked-interface cleanup runs on the cluster's nodes, so
//     during a teardown nothing removes them.
//
// So before the destroy the runner waits, bounded, for the load balancers' interfaces to go and
// deletes the CNI's unattached ones; and after a destroy that failed, it deletes the CNI's unattached
// ones again (the node group's own nodes are terminated DURING the destroy) and, when it deleted any,
// runs the destroy once more. This is the order eksctl and terraform-aws-eks document for a clean
// EKS teardown. Everything here is best effort and logged: it never stops a teardown.

// elbInterfaceWait bounds the wait for the load balancers' interfaces. A var so a test can shorten it.
var elbInterfaceWait = 5 * time.Minute

// awsInterfacePoll is how often the interfaces are re-listed. A var for the same reason.
var awsInterfacePoll = 10 * time.Second

// The AWS calls, as variables so the policy can be driven without an AWS account.
var (
	awsLoadBalancerInterfaces = coreaws.LoadBalancerInterfacesIn
	awsReapCNIInterfaces      = coreaws.ReapLeakedCNIInterfaces
)

// awsNetworkScope names the network an AWS environment's teardown cleans: its region, its VPC and
// its EKS cluster. An empty VPC means there is nothing to clean.
type awsNetworkScope struct {
	Region      string
	VPCID       string
	ClusterName string
}

// awsNetworkScopeFromOutputs reads the scope from the environment's outputs. It is empty for any
// provider other than aws, and for an aws environment whose outputs name no VPC.
func awsNetworkScopeFromOutputs(providerSlug, region string, outputs map[string]interface{}) awsNetworkScope {
	if providerSlug != "aws" {
		return awsNetworkScope{}
	}
	return awsNetworkScope{
		Region:      region,
		VPCID:       outputValueString(outputs, "vpc_id"),
		ClusterName: cloud.ExtractClusterName(outputs),
	}
}

// outputValueString reads a string output in either the `{"value": …}` shape or bare.
func outputValueString(outputs map[string]interface{}, key string) string {
	v, ok := outputs[key]
	if !ok {
		return ""
	}
	if m, ok := v.(map[string]interface{}); ok {
		v = m["value"]
	}
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

// prepareAWSNetworkForDestroy waits for the load balancers' interfaces to go and deletes the VPC
// CNI's unattached interfaces, before the destroy.
func prepareAWSNetworkForDestroy(ctx context.Context, out io.Writer, scope awsNetworkScope) {
	if scope.VPCID == "" {
		return
	}
	left, err := coreaws.WaitUntilGone(ctx, elbInterfaceWait, awsInterfacePoll, func(ctx context.Context) ([]string, error) {
		return awsLoadBalancerInterfaces(ctx, scope.Region, scope.VPCID)
	})
	switch {
	case len(left) > 0:
		fmt.Fprintf(out, "   Warning: %d load-balancer network interface(s) still in %s after %s (%s); the destroy may "+
			"fail on the subnets they sit in.\n", len(left), scope.VPCID, elbInterfaceWait, strings.Join(left, ", "))
	case err != nil:
		fmt.Fprintf(out, "   Warning: could not confirm the load balancers' network interfaces are gone: %v\n", err)
	}
	reapCNIInterfaces(ctx, out, scope)
}

// reapCNIInterfaces deletes the VPC CNI's unattached interfaces for this cluster and reports how many
// it deleted.
func reapCNIInterfaces(ctx context.Context, out io.Writer, scope awsNetworkScope) int {
	if scope.VPCID == "" || scope.ClusterName == "" {
		return 0
	}
	deleted, err := awsReapCNIInterfaces(ctx, scope.Region, scope.VPCID, scope.ClusterName)
	if len(deleted) > 0 {
		fmt.Fprintf(out, "   Deleted %d network interface(s) the VPC CNI left unattached: %s\n", len(deleted), strings.Join(deleted, ", "))
	}
	if err != nil {
		fmt.Fprintf(out, "   Warning: could not delete every unattached VPC CNI network interface: %v\n", err)
	}
	return len(deleted)
}

// retryDestroyAfterCNIReap runs after a destroy that failed: it deletes the VPC CNI's unattached
// interfaces and, when it deleted any, runs the destroy once more. Otherwise it returns the failure
// unchanged.
func retryDestroyAfterCNIReap(ctx context.Context, out io.Writer, scope awsNetworkScope, destroyErr error, destroy func() error) error {
	if destroyErr == nil || ctx.Err() != nil {
		return destroyErr
	}
	if reapCNIInterfaces(ctx, out, scope) == 0 {
		return destroyErr
	}
	fmt.Fprintln(out, "   Retrying the destroy now that those interfaces are gone.")
	return destroy()
}
