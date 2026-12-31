// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

// talosOSImage pulls the Talos version out of a node's osImage ("Talos (v1.13.6)").
var talosOSImage = regexp.MustCompile(`Talos \((v[0-9][^)]*)\)`)

// kubeNodes is the slice of `kubectl get nodes -o json` the read uses.
type kubeNodes struct {
	Items []struct {
		Metadata struct {
			Name   string            `json:"name"`
			Labels map[string]string `json:"labels"`
		} `json:"metadata"`
		Status struct {
			NodeInfo struct {
				KubeletVersion string `json:"kubeletVersion"`
				OSImage        string `json:"osImage"`
			} `json:"nodeInfo"`
		} `json:"status"`
	} `json:"items"`
}

// readTalos reads a hetzner (Talos) cluster through its own Kubernetes API: GET /version for the
// control plane and the node list for each kubelet's version. There is no cloud API that knows the
// Kubernetes version of a Talos cluster, so the cluster is asked. The Talos version is read from a
// control-plane node's osImage (any node when no control-plane label is set). Both reads need only
// `get` on /version and `list` on nodes.
func readTalos(ctx context.Context, kubectl KubectlFunc) (observed, error) {
	raw, err := kubectl(ctx, "version", "-o", "json")
	if err != nil {
		return observed{}, fmt.Errorf("kubernetes /version: %w", err)
	}
	var v struct {
		ServerVersion struct {
			GitVersion string `json:"gitVersion"`
		} `json:"serverVersion"`
	}
	if err := json.Unmarshal([]byte(raw), &v); err != nil || v.ServerVersion.GitVersion == "" {
		return observed{}, fmt.Errorf("kubernetes /version: no server version in the answer")
	}
	o := observed{controlPlane: ControlPlane{Version: strings.TrimPrefix(v.ServerVersion.GitVersion, "v")}}

	nodesRaw, nerr := kubectl(ctx, "get", "nodes", "-o", "json")
	var nodes kubeNodes
	switch {
	case nerr != nil:
		o.poolsWhy = sanitize(fmt.Sprintf("kubernetes list nodes: %v", nerr))
	case json.Unmarshal([]byte(nodesRaw), &nodes) != nil:
		o.poolsWhy = "kubernetes list nodes: the answer was not a node list"
	default:
		talosAny := ""
		for _, n := range nodes.Items {
			o.pools = append(o.pools, NodePool{Name: n.Metadata.Name, Version: strings.TrimPrefix(n.Status.NodeInfo.KubeletVersion, "v")})
			m := talosOSImage.FindStringSubmatch(n.Status.NodeInfo.OSImage)
			if m == nil {
				continue
			}
			if _, cp := n.Metadata.Labels["node-role.kubernetes.io/control-plane"]; cp && o.controlPlane.PlatformVersion == "" {
				o.controlPlane.PlatformVersion = m[1]
			}
			if talosAny == "" {
				talosAny = m[1]
			}
		}
		if o.controlPlane.PlatformVersion == "" {
			o.controlPlane.PlatformVersion = talosAny
		}
	}
	o.support, o.supportWhy = upstreamSupport(o.controlPlane.Version)
	return o, nil
}
