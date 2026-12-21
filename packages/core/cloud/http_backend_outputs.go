// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

// maxStateBytes bounds the state document ReadOutputs accepts. A state larger than this is refused
// rather than read: the caller wants a handful of outputs, not an unbounded allocation.
const maxStateBytes = 64 << 20

// stateOutputsClient is the HTTP client ReadOutputs uses. A var so a test can point it elsewhere.
var stateOutputsClient = &http.Client{Timeout: 60 * time.Second}

// ReadOutputs fetches the environment's state from the console's state proxy (the same GET the
// http backend makes) and returns its root-module outputs as name → value, the shape `tofu output
// -json` decodes to. It starts no process and needs no OpenTofu: outputs are plain JSON in the
// state document. A state that does not exist yet has no outputs.
//
// The values can be sensitive (a kubeconfig, a talosconfig). They are returned to the caller only;
// nothing here logs them, and an error names the status, never the body.
func (c *HTTPBackendConfig) ReadOutputs(ctx context.Context) (map[string]any, error) {
	body, err := c.ReadState(ctx)
	if err != nil {
		return nil, err
	}
	return decodeStateOutputs(body)
}

// ReadState fetches the environment's raw state document from the console's state proxy. A state
// that does not exist yet is an empty document (nil, nil). The bytes can hold sensitive values; the
// caller keeps them in memory.
func (c *HTTPBackendConfig) ReadState(ctx context.Context) ([]byte, error) {
	if c == nil || c.ConsoleURL == "" || c.JobID == "" {
		return nil, errors.New("the state backend has no console URL or job id")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.stateAddress(), nil)
	if err != nil {
		return nil, fmt.Errorf("build the state request: %w", err)
	}
	req.SetBasicAuth("alethia", c.Token)
	req.Header.Set("Accept", "application/json")
	resp, err := stateOutputsClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("read the state from the state proxy: %w", err)
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNoContent, http.StatusNotFound:
		return nil, nil
	default:
		return nil, fmt.Errorf("the state proxy answered %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxStateBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read the state body: %w", err)
	}
	if len(body) > maxStateBytes {
		return nil, fmt.Errorf("the state is larger than %d bytes", maxStateBytes)
	}
	return body, nil
}

// decodeStateOutputs returns the root-module outputs of a state document (format version 4) as
// name → value. An empty document is a state with no outputs.
func decodeStateOutputs(body []byte) (map[string]any, error) {
	out := map[string]any{}
	if len(body) == 0 {
		return out, nil
	}
	var st struct {
		Version int `json:"version"`
		Outputs map[string]struct {
			Value json.RawMessage `json:"value"`
		} `json:"outputs"`
	}
	if err := json.Unmarshal(body, &st); err != nil {
		return nil, fmt.Errorf("the state is not valid JSON: %w", err)
	}
	if st.Version != 4 {
		return nil, fmt.Errorf("the state is format version %d; only version 4 is read", st.Version)
	}
	for name, o := range st.Outputs {
		var v any
		if len(o.Value) > 0 {
			if err := json.Unmarshal(o.Value, &v); err != nil {
				return nil, fmt.Errorf("output %q is not valid JSON: %w", name, err)
			}
		}
		out[name] = v
	}
	return out, nil
}
