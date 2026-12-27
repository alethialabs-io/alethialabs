// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
)

// CivoVolume is the part of a Civo volume (GET /v2/volumes) a teardown reads.
type CivoVolume struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	NetworkID string `json:"network_id"`
	ClusterID string `json:"cluster_id"`
	Status    string `json:"status"`
	SizeGB    int    `json:"size_gb"`
}

// CivoVolumeAvailable is the status of a volume attached to nothing, the only state Civo deletes.
const CivoVolumeAvailable = "available"

// civoToken reads the API key the runner exports for a civo job.
func civoToken() (string, error) {
	token := os.Getenv("CIVO_TOKEN")
	if token == "" {
		return "", fmt.Errorf("CIVO_TOKEN is not set: the runner exports it from the connected Civo account")
	}
	return token, nil
}

// civoDo sends one authenticated request to the Civo API and decodes a 2xx JSON answer into into
// (nil skips decoding). The token is sent only in the Authorization header and never appears in an
// error.
func civoDo(ctx context.Context, method, path string, into any) error {
	token, err := civoToken()
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, civoAPIBase+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	res, err := civoHTTPClient.Do(req)
	if err != nil {
		return fmt.Errorf("civo %s %s: %w", method, path, err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("civo %s %s: read answer: %w", method, path, err)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("civo %s %s: status %d: %s", method, path, res.StatusCode, clipCivoBody(body))
	}
	if into == nil {
		return nil
	}
	if err := json.Unmarshal(body, into); err != nil {
		return fmt.Errorf("civo %s %s: decode answer: %w", method, path, err)
	}
	return nil
}

// clipCivoBody keeps an error answer short enough for a job log.
func clipCivoBody(b []byte) string {
	const max = 300
	if len(b) > max {
		return string(b[:max]) + "…"
	}
	return string(b)
}

// ListCivoVolumes lists every volume in one Civo region (GET /v2/volumes?region=).
func ListCivoVolumes(ctx context.Context, region string) ([]CivoVolume, error) {
	var vols []CivoVolume
	if err := civoDo(ctx, http.MethodGet, "/volumes?region="+url.QueryEscape(region), &vols); err != nil {
		return nil, err
	}
	return vols, nil
}

// DeleteCivoVolume deletes one volume (DELETE /v2/volumes/{id}?region=). Civo refuses an attached one.
func DeleteCivoVolume(ctx context.Context, region, id string) error {
	return civoDo(ctx, http.MethodDelete, "/volumes/"+url.PathEscape(id)+"?region="+url.QueryEscape(region), nil)
}
