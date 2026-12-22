// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package aws

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/ec2"
	ec2types "github.com/aws/aws-sdk-go-v2/service/ec2/types"
)

// CNIClusterTag is the tag the Amazon VPC CNI puts on every network interface it creates for a
// node, valued with the EKS cluster's name.
const CNIClusterTag = "cluster.k8s.amazonaws.com/name"

// eniAPI is the part of the EC2 API the CNI interface reaper uses.
type eniAPI interface {
	DescribeNetworkInterfaces(ctx context.Context, in *ec2.DescribeNetworkInterfacesInput, opts ...func(*ec2.Options)) (*ec2.DescribeNetworkInterfacesOutput, error)
	DeleteNetworkInterface(ctx context.Context, in *ec2.DeleteNetworkInterfaceInput, opts ...func(*ec2.Options)) (*ec2.DeleteNetworkInterfaceOutput, error)
}

// ReapLeakedCNIInterfaces deletes the network interfaces the VPC CNI created for clusterName's
// nodes and left behind unattached in vpcID, and returns the ids it deleted.
//
// The CNI gives a node secondary interfaces of its own, and one it held detached when the node was
// terminated stays `available`: its leaked-interface cleanup runs on the cluster's nodes, and during
// a teardown there are none left. That interface still sits in a subnet and references the node
// security group, so `tofu destroy` fails on both with DependencyViolation.
//
// The selection is narrow on purpose: unattached (`available`), inside this environment's VPC, and
// tagged by the CNI with THIS cluster's name. A VPC the customer shares with other clusters keeps
// their interfaces, and an attached interface belongs to something still running. Either argument
// empty selects nothing.
func ReapLeakedCNIInterfaces(ctx context.Context, region, vpcID, clusterName string) ([]string, error) {
	if vpcID == "" || clusterName == "" {
		return nil, nil
	}
	c, err := NewEC2Client(ctx, AWSOptions{Region: region})
	if err != nil {
		return nil, err
	}
	return reapLeakedCNIInterfaces(ctx, c.Client, vpcID, clusterName)
}

// reapLeakedCNIInterfaces is ReapLeakedCNIInterfaces over an injected API.
func reapLeakedCNIInterfaces(ctx context.Context, api eniAPI, vpcID, clusterName string) ([]string, error) {
	if vpcID == "" || clusterName == "" {
		return nil, nil
	}
	in := &ec2.DescribeNetworkInterfacesInput{
		Filters: []ec2types.Filter{
			{Name: aws.String("vpc-id"), Values: []string{vpcID}},
			{Name: aws.String("status"), Values: []string{string(ec2types.NetworkInterfaceStatusAvailable)}},
			{Name: aws.String("tag:" + CNIClusterTag), Values: []string{clusterName}},
		},
	}
	var ids []string
	for {
		out, err := api.DescribeNetworkInterfaces(ctx, in)
		if err != nil {
			return nil, fmt.Errorf("list the cluster's unattached network interfaces: %w", err)
		}
		for _, ni := range out.NetworkInterfaces {
			if leakedCNIInterface(ni, vpcID, clusterName) {
				ids = append(ids, aws.ToString(ni.NetworkInterfaceId))
			}
		}
		if aws.ToString(out.NextToken) == "" {
			break
		}
		in.NextToken = out.NextToken
	}
	var deleted []string
	var errs []error
	for _, id := range ids {
		if _, err := api.DeleteNetworkInterface(ctx, &ec2.DeleteNetworkInterfaceInput{NetworkInterfaceId: aws.String(id)}); err != nil {
			errs = append(errs, fmt.Errorf("delete %s: %w", id, err))
			continue
		}
		deleted = append(deleted, id)
	}
	return deleted, errors.Join(errs...)
}

// leakedCNIInterface re-checks, on the interface itself, every condition the filter asked for, so a
// filter the API ignores or widens cannot select an interface outside them.
func leakedCNIInterface(ni ec2types.NetworkInterface, vpcID, clusterName string) bool {
	if aws.ToString(ni.VpcId) != vpcID || ni.Status != ec2types.NetworkInterfaceStatusAvailable || ni.Attachment != nil {
		return false
	}
	for _, t := range ni.TagSet {
		if aws.ToString(t.Key) == CNIClusterTag && aws.ToString(t.Value) == clusterName {
			return true
		}
	}
	return false
}

// LoadBalancerInterfacesIn lists the network interfaces Elastic Load Balancing owns in vpcID (their
// description starts with "ELB "). A load balancer's interfaces outlive the load balancer by a few
// minutes, and while they exist the subnets they sit in cannot be deleted.
func LoadBalancerInterfacesIn(ctx context.Context, region, vpcID string) ([]string, error) {
	if vpcID == "" {
		return nil, nil
	}
	c, err := NewEC2Client(ctx, AWSOptions{Region: region})
	if err != nil {
		return nil, err
	}
	return loadBalancerInterfaces(ctx, c.Client, vpcID)
}

// loadBalancerInterfaces is LoadBalancerInterfacesIn over an injected API.
func loadBalancerInterfaces(ctx context.Context, api eniAPI, vpcID string) ([]string, error) {
	in := &ec2.DescribeNetworkInterfacesInput{
		Filters: []ec2types.Filter{
			{Name: aws.String("vpc-id"), Values: []string{vpcID}},
			{Name: aws.String("description"), Values: []string{"ELB *"}},
		},
	}
	var ids []string
	for {
		out, err := api.DescribeNetworkInterfaces(ctx, in)
		if err != nil {
			return nil, fmt.Errorf("list the load balancers' network interfaces: %w", err)
		}
		for _, ni := range out.NetworkInterfaces {
			if aws.ToString(ni.VpcId) == vpcID {
				ids = append(ids, aws.ToString(ni.NetworkInterfaceId))
			}
		}
		if aws.ToString(out.NextToken) == "" {
			return ids, nil
		}
		in.NextToken = out.NextToken
	}
}

// WaitUntilGone polls list until it returns nothing or timeout passes, and returns what the last
// successful list still held. A list that fails keeps the previous answer: the wait is bounded and
// the caller logs what remains, so a throttled call never reads as "gone".
func WaitUntilGone(ctx context.Context, timeout, poll time.Duration, list func(context.Context) ([]string, error)) ([]string, error) {
	deadline := time.Now().Add(timeout)
	var last []string
	var lastErr error
	for {
		ids, err := list(ctx)
		if err == nil {
			if len(ids) == 0 {
				return nil, nil
			}
			last, lastErr = ids, nil
		} else {
			lastErr = err
		}
		if time.Now().After(deadline) {
			return last, lastErr
		}
		select {
		case <-ctx.Done():
			return last, ctx.Err()
		case <-time.After(poll):
		}
	}
}
