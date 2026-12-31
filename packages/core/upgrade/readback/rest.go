// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package readback

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// Base URLs. Constants in production; tests redirect through the injected http.Client's transport,
// so the URL construction is still exercised.
const (
	armBase = "https://management.azure.com"
	// aksAPIVersion matches the version the AKS mint pins (packages/core/cloud/azure_namespace_mint.go).
	aksAPIVersion = "2024-09-01"
	gkeBase       = "https://container.googleapis.com"
	gkeUpgradeDoc = "https://cloud.google.com/kubernetes-engine/docs/reference/rest/v1/projects.locations.clusters/fetchClusterUpgradeInfo"
)

// segmentRe is what a cloud resource name segment may be. The names come from the snapshot and the
// tofu outputs (a BYO-IaC module writes its own outputs), so a "." / ".." or anything outside this set
// is refused before it reaches a URL path.
var segmentRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._()-]{0,252}$`)

// validSegments reports whether every value is a safe single path segment.
func validSegments(values ...string) error {
	for _, v := range values {
		if !segmentRe.MatchString(v) || strings.Trim(v, ".") == "" {
			return fmt.Errorf("refusing resource name %q: not a plain cloud resource name", v)
		}
	}
	return nil
}

// getJSON performs one bearer-authenticated GET and decodes the JSON body. The token is only ever in
// the Authorization header; an error carries the status and a bounded, scrubbed body snippet.
func getJSON(ctx context.Context, client *http.Client, rawURL, token string, into any) error {
	if strings.TrimSpace(token) == "" {
		return errors.New("empty access token")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d: %s", resp.StatusCode, sanitize(string(body)))
	}
	if err := json.Unmarshal(body, into); err != nil {
		return fmt.Errorf("decode: %w", err)
	}
	return nil
}

// aksCluster is the slice of the AKS ManagedCluster resource the read uses.
type aksCluster struct {
	Properties struct {
		KubernetesVersion        string `json:"kubernetesVersion"`
		CurrentKubernetesVersion string `json:"currentKubernetesVersion"`
		SupportPlan              string `json:"supportPlan"`
		AgentPoolProfiles        []struct {
			Name                       string `json:"name"`
			OrchestratorVersion        string `json:"orchestratorVersion"`
			CurrentOrchestratorVersion string `json:"currentOrchestratorVersion"`
		} `json:"agentPoolProfiles"`
	} `json:"properties"`
}

// readAKS reads an AKS cluster with one ARM GET (managedClusters/read). The RUNNING version is
// currentKubernetesVersion; kubernetesVersion is the one asked for and is used only when AKS did not
// report the current one (older API answers).
func readAKS(ctx context.Context, client *http.Client, token TokenSource, t Target) (observed, error) {
	if t.AccountID == "" || t.ResourceGroup == "" {
		return observed{}, fmt.Errorf("aks: subscription and resource group must be set (got %q / %q)", t.AccountID, t.ResourceGroup)
	}
	if err := validSegments(t.AccountID, t.ResourceGroup, t.ClusterName); err != nil {
		return observed{}, fmt.Errorf("aks: %w", err)
	}
	tok, err := token(ctx)
	if err != nil {
		return observed{}, fmt.Errorf("aks: mint ARM token: %w", err)
	}
	u := fmt.Sprintf("%s/subscriptions/%s/resourceGroups/%s/providers/Microsoft.ContainerService/managedClusters/%s?api-version=%s",
		armBase, url.PathEscape(t.AccountID), url.PathEscape(t.ResourceGroup), url.PathEscape(t.ClusterName), aksAPIVersion)
	var mc aksCluster
	if err := getJSON(ctx, client, u, tok, &mc); err != nil {
		return observed{}, fmt.Errorf("aks managedClusters.get %q: %w", t.ClusterName, err)
	}
	running := mc.Properties.CurrentKubernetesVersion
	if running == "" {
		return observed{}, fmt.Errorf("aks managedClusters.get %q: the cluster reported no current version", t.ClusterName)
	}
	o := observed{controlPlane: ControlPlane{Version: running}}
	for _, p := range mc.Properties.AgentPoolProfiles {
		v := p.CurrentOrchestratorVersion
		if v == "" {
			v = p.OrchestratorVersion
		}
		o.pools = append(o.pools, NodePool{Name: p.Name, Version: v})
	}
	o.support, o.supportWhy = aksSupport(running, mc.Properties.SupportPlan)
	return o, nil
}

// gkeCluster is the slice of the GKE Cluster resource the read uses.
type gkeCluster struct {
	CurrentMasterVersion string `json:"currentMasterVersion"`
	NodePools            []struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	} `json:"nodePools"`
	ReleaseChannel struct {
		Channel string `json:"channel"`
	} `json:"releaseChannel"`
}

// gkeUpgradeInfo is the slice of ClusterUpgradeInfo the read uses.
type gkeUpgradeInfo struct {
	EndOfStandardSupportTimestamp string `json:"endOfStandardSupportTimestamp"`
	EndOfExtendedSupportTimestamp string `json:"endOfExtendedSupportTimestamp"`
}

// readGKE reads a GKE cluster: clusters.get (control-plane and node-pool versions, release channel)
// and clusters:fetchClusterUpgradeInfo (the end of standard and extended support). Both need only
// container.clusters.get.
func readGKE(ctx context.Context, client *http.Client, token TokenSource, t Target) (observed, error) {
	if t.AccountID == "" || t.Region == "" {
		return observed{}, fmt.Errorf("gke: project and location must be set (got %q / %q)", t.AccountID, t.Region)
	}
	if err := validSegments(t.AccountID, t.Region, t.ClusterName); err != nil {
		return observed{}, fmt.Errorf("gke: %w", err)
	}
	tok, err := token(ctx)
	if err != nil {
		return observed{}, fmt.Errorf("gke: mint token: %w", err)
	}
	name := fmt.Sprintf("projects/%s/locations/%s/clusters/%s", url.PathEscape(t.AccountID), url.PathEscape(t.Region), url.PathEscape(t.ClusterName))
	var c gkeCluster
	if err := getJSON(ctx, client, gkeBase+"/v1/"+name, tok, &c); err != nil {
		return observed{}, fmt.Errorf("gke clusters.get %q: %w", t.ClusterName, err)
	}
	if c.CurrentMasterVersion == "" {
		return observed{}, fmt.Errorf("gke clusters.get %q: the cluster reported no version", t.ClusterName)
	}
	o := observed{controlPlane: ControlPlane{Version: c.CurrentMasterVersion}}
	for _, p := range c.NodePools {
		o.pools = append(o.pools, NodePool{Name: p.Name, Version: p.Version})
	}

	plan := "standard"
	if c.ReleaseChannel.Channel == "EXTENDED" {
		plan = "extended"
	}
	var info gkeUpgradeInfo
	if err := getJSON(ctx, client, gkeBase+"/v1/"+name+":fetchClusterUpgradeInfo", tok, &info); err != nil {
		o.supportWhy = sanitize(fmt.Sprintf("gke fetchClusterUpgradeInfo: %v", err))
		return o, nil
	}
	s := Support{Plan: plan, Source: SupportFromProviderAPI, SourceURL: gkeUpgradeDoc}
	s.StandardEnd, _ = parseDate(info.EndOfStandardSupportTimestamp)
	s.ExtendedEnd, _ = parseDate(info.EndOfExtendedSupportTimestamp)
	s.End = s.StandardEnd
	if plan == "extended" {
		s.End = s.ExtendedEnd
	}
	if s.End == "" {
		o.supportWhy = "GKE returned no " + plan + " support end for this cluster"
		return o, nil
	}
	o.support = &s
	return o, nil
}
