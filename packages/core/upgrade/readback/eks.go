// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/eks"
	ekstypes "github.com/aws/aws-sdk-go-v2/service/eks/types"
)

// eksVersionsAPIDoc is the published source of the EKS support dates this reader returns.
const eksVersionsAPIDoc = "https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeClusterVersions.html"

// readEKS reads an EKS cluster: DescribeCluster (control-plane version, platform version, support
// type), ListNodegroups + DescribeNodegroup (managed node group versions), and
// DescribeClusterVersions (the end of standard and extended support for the running minor).
//
// Nodes Karpenter launches are not node groups and are not read here: their kubelet version follows
// the AMI Karpenter picks. That is stated, not hidden (NodePoolsRead counts node groups only).
func readEKS(ctx context.Context, api EKSAPI, clusterName string) (observed, error) {
	out, err := api.DescribeCluster(ctx, &eks.DescribeClusterInput{Name: aws.String(clusterName)})
	if err != nil {
		return observed{}, fmt.Errorf("eks DescribeCluster %q: %w", clusterName, err)
	}
	c := out.Cluster
	if c == nil || aws.ToString(c.Version) == "" {
		return observed{}, fmt.Errorf("eks DescribeCluster %q: the cluster reported no version", clusterName)
	}
	o := observed{controlPlane: ControlPlane{Version: aws.ToString(c.Version), PlatformVersion: aws.ToString(c.PlatformVersion)}}

	// Node groups: a failure here does not unread the control plane; it is recorded as zero pools.
	var next *string
	names := []string{}
	for {
		page, lerr := api.ListNodegroups(ctx, &eks.ListNodegroupsInput{ClusterName: aws.String(clusterName), NextToken: next})
		if lerr != nil {
			o.poolsWhy = sanitize(fmt.Sprintf("eks ListNodegroups: %v", lerr))
			break
		}
		names = append(names, page.Nodegroups...)
		if page.NextToken == nil || len(names) >= maxNodePools {
			break
		}
		next = page.NextToken
	}
	if len(names) > maxNodePools {
		names = names[:maxNodePools]
	}
	for _, n := range names {
		ng, derr := api.DescribeNodegroup(ctx, &eks.DescribeNodegroupInput{ClusterName: aws.String(clusterName), NodegroupName: aws.String(n)})
		if derr != nil || ng.Nodegroup == nil {
			continue
		}
		o.pools = append(o.pools, NodePool{Name: n, Version: aws.ToString(ng.Nodegroup.Version)})
	}

	plan := "standard"
	if c.UpgradePolicy != nil && c.UpgradePolicy.SupportType == ekstypes.SupportTypeExtended {
		plan = "extended"
	}
	o.support, o.supportWhy = eksSupport(ctx, api, o.controlPlane.Version, plan)
	return o, nil
}

// eksSupport asks EKS for the support window of one minor version.
func eksSupport(ctx context.Context, api EKSAPI, running, plan string) (*Support, string) {
	v, ok := parseVersion(running)
	if !ok {
		return nil, fmt.Sprintf("could not parse the running version %q", running)
	}
	out, err := api.DescribeClusterVersions(ctx, &eks.DescribeClusterVersionsInput{
		ClusterVersions: []string{v.minorKey()},
		IncludeAll:      aws.Bool(true),
	})
	if err != nil {
		return nil, sanitize(fmt.Sprintf("eks DescribeClusterVersions: %v", err))
	}
	for _, info := range out.ClusterVersions {
		if aws.ToString(info.ClusterVersion) != v.minorKey() {
			continue
		}
		s := Support{Plan: plan, Source: SupportFromProviderAPI, SourceURL: eksVersionsAPIDoc}
		if info.EndOfStandardSupportDate != nil {
			s.StandardEnd = dateOnly(*info.EndOfStandardSupportDate)
		}
		if info.EndOfExtendedSupportDate != nil {
			s.ExtendedEnd = dateOnly(*info.EndOfExtendedSupportDate)
		}
		s.End = s.StandardEnd
		if plan == "extended" {
			s.End = s.ExtendedEnd
		}
		if s.End == "" {
			return nil, fmt.Sprintf("EKS returned no %s support end for %s", plan, v.minorKey())
		}
		return &s, ""
	}
	return nil, fmt.Sprintf("EKS did not list version %s", v.minorKey())
}
