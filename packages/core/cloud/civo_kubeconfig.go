// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// ErrCivoClusterNotFound is a cluster name that no cluster in the region carries.
var ErrCivoClusterNotFound = errors.New("no civo cluster with that name in the region")

// civoClusterPage is one page of GET /v2/kubernetes/clusters: the only paginated Civo list a
// kubeconfig read walks.
type civoClusterPage struct {
	Page  int `json:"page"`
	Pages int `json:"pages"`
	Items []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"items"`
}

// civoClusterPageLimit bounds the walk: a page is 20 clusters, so this is far past any real account,
// and a server that keeps reporting more pages cannot hold the caller forever.
const civoClusterPageLimit = 50

// FindCivoClusterID returns the id of the cluster named name in region (a Civo region code, e.g.
// FRA1), walking every page of GET /v2/kubernetes/clusters. Civo names are unique per region, so
// two matches are an answer the caller must not guess between and are refused.
func FindCivoClusterID(ctx context.Context, region, name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("no cluster name to look up")
	}
	var found []string
	for page := 1; page <= civoClusterPageLimit; page++ {
		var p civoClusterPage
		path := fmt.Sprintf("/kubernetes/clusters?region=%s&page=%d", url.QueryEscape(region), page)
		if err := civoDo(ctx, http.MethodGet, path, &p); err != nil {
			return "", err
		}
		for _, c := range p.Items {
			if c.Name == name && c.ID != "" {
				found = append(found, c.ID)
			}
		}
		if p.Pages <= page || len(p.Items) == 0 {
			break
		}
	}
	switch len(found) {
	case 0:
		return "", ErrCivoClusterNotFound
	case 1:
		return found[0], nil
	default:
		return "", fmt.Errorf("%d civo clusters in %s are named %q", len(found), region, name)
	}
}

// ResolveCivoKubeconfig returns the admin kubeconfig Civo holds for the cluster named name in the
// configured region (region may be the console's spelling; civoRegion normalises it). It is the
// k3s admin client certificate the Civo dashboard hands out: Civo offers no way to issue a shorter
// one, so its lifetime is the cluster's, not the caller's. It stays in memory.
func ResolveCivoKubeconfig(ctx context.Context, region, name string) (string, error) {
	r := civoRegion(region)
	id, err := FindCivoClusterID(ctx, r, name)
	if err != nil {
		return "", err
	}
	token, err := civoToken()
	if err != nil {
		return "", err
	}
	return fetchCivoKubeconfig(ctx, id, r, token)
}
