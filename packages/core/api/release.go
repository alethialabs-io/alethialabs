// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// The client half of releasing an environment (#6927; the route is
// apps/console/app/api/cli/projects/[id]/release/route.ts). A release means Alethia stops managing
// the environment and destroys nothing. The CLI downloads the handover bundle first (GET), then
// sends its digest with the release (POST). A person's own login is released directly; a service
// token, or a request made for an agent, is answered ReleaseStatusApprovalRequired with a pending
// approval a person decides in the console, and the same POST made again once it is approved
// releases.

// The two outcomes of a release request.
const (
	ReleaseStatusReleased         = "released"
	ReleaseStatusApprovalRequired = "approval_required"
)

// ApprovalOperationRelease is the approval operation an environment release waits under.
const ApprovalOperationRelease = "release"

// handoverBundleLimit bounds how much of a bundle is read. A bundle is a state, a module and a
// README; a state of this size would be a fleet, not an environment.
const handoverBundleLimit = 512 << 20

// HandoverBundle is an environment's handover bundle as downloaded: the .tar.gz bytes, their
// sha256 (checked against the one the control plane sent), the managed resource count, the file
// name the control plane suggests and the `project/environment` reference a release is confirmed with.
type HandoverBundle struct {
	Bytes     []byte
	SHA256    string
	Resources int
	FileName  string
	Ref       string
}

// ReleaseRequest is the body of a release.
type ReleaseRequest struct {
	// Env is the environment, by name or id. Required: a release never defaults.
	Env string `json:"env"`
	// Confirm is the typed `project/environment`.
	Confirm string `json:"confirm"`
	// Reason is why, recorded in the Activity log.
	Reason string `json:"reason"`
	// BundleSHA256 is the digest of the handover bundle the caller downloaded.
	BundleSHA256 string `json:"bundle_sha256"`
}

// ReleaseResponse is what a release answers: Status is ReleaseStatusReleased (with Resources, and
// the ApprovalID it ran under for a credential that needed one) or ReleaseStatusApprovalRequired
// (with the pending Approval and the console path where a person decides it).
type ReleaseResponse struct {
	Status       string    `json:"status"`
	BundleSHA256 string    `json:"bundle_sha256"`
	Resources    *int      `json:"resources,omitempty"`
	ApprovalID   *string   `json:"approval_id,omitempty"`
	Approval     *Approval `json:"approval,omitempty"`
	ApprovePath  string    `json:"approve_path,omitempty"`
}

// DownloadHandoverBundle downloads the handover bundle of environment env of project, and refuses
// one whose bytes do not hash to the digest the control plane named.
func (c *Client) DownloadHandoverBundle(project, env string) (*HandoverBundle, error) {
	endpoint := withEnvParam(fmt.Sprintf("%s/cli/projects/%s/release", c.baseURL, url.PathEscape(project)), env)
	req, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}
	c.setAuthHeaders(req)
	resp, err := c.send(req)
	if err != nil {
		return nil, fmt.Errorf("failed to download the handover bundle: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("failed to download the handover bundle: %w", responseError(resp))
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, handoverBundleLimit+1))
	if err != nil {
		return nil, fmt.Errorf("failed to download the handover bundle: %w", err)
	}
	if len(body) > handoverBundleLimit {
		return nil, fmt.Errorf("the handover bundle is larger than %d MiB, which this CLI does not read", handoverBundleLimit>>20)
	}
	sum := sha256.Sum256(body)
	got := hex.EncodeToString(sum[:])
	want := strings.TrimSpace(resp.Header.Get("X-Alethia-Bundle-Sha256"))
	if want == "" || got != want {
		return nil, fmt.Errorf("the handover bundle's bytes hash to %s, not to the %q the control plane named; nothing was written", got, want)
	}
	resources, _ := strconv.Atoi(resp.Header.Get("X-Alethia-Bundle-Resources"))
	return &HandoverBundle{
		Bytes:     body,
		SHA256:    got,
		Resources: resources,
		FileName:  attachmentName(resp.Header.Get("Content-Disposition")),
		Ref:       strings.TrimSpace(resp.Header.Get("X-Alethia-Release-Ref")),
	}, nil
}

// attachmentName is the file name a Content-Disposition header suggests, reduced to its base name,
// or "" when it names none.
func attachmentName(header string) string {
	_, params, err := mime.ParseMediaType(header)
	if err != nil {
		return ""
	}
	name := params["filename"]
	if i := strings.LastIndexAny(name, `/\`); i >= 0 {
		name = name[i+1:]
	}
	if name == "." || name == ".." {
		return ""
	}
	return name
}

// ReleaseEnvironment releases an environment of project, or records the approval it waits for.
func (c *Client) ReleaseEnvironment(project string, body ReleaseRequest) (*ReleaseResponse, error) {
	var resp ReleaseResponse
	if err := c.doPost(fmt.Sprintf("%s/cli/projects/%s/release", c.baseURL, url.PathEscape(project)), body, &resp); err != nil {
		return nil, fmt.Errorf("failed to release the environment: %w", err)
	}
	return &resp, nil
}
